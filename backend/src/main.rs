mod alerting;
mod analytics;
mod api;
mod cities;
mod collectors;
mod config;
mod corridor_intel;
mod detours;
mod models;
mod quality_canary;
mod r2_publisher;
mod storage;

use std::net::SocketAddr;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tracing::info;
use tracing_subscriber::EnvFilter;

use crate::analytics::AnalyticsEngine;
use crate::api::{build_router, AppState, RateLimiter};
use crate::cities::CityRegistry;
use crate::collectors::pdp_plk::check_pdp_api;
use crate::collectors::{spawn_background_tasks, SourceHealthRegistry};
use crate::config::AppConfig;
use crate::corridor_intel::CorridorIntelEngine;
use crate::detours::DetourEngine;
use crate::quality_canary::QualityCanaryEngine;
use crate::r2_publisher::{check_r2_connection, spawn_r2_publisher, R2PublisherStatus};
use crate::storage::StorageHandle;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let config = Arc::new(AppConfig::from_env());

    // Tryby jednorazowej weryfikacji konfiguracji (np. w skryptach instalacyjnych Raspberry Pi).
    let wants_r2_check = args.iter().any(|a| a == "--check-r2");
    let wants_pdp_check = args.iter().any(|a| a == "--check-pdp");
    if wants_r2_check || wants_pdp_check {
        let mut ok = true;
        if wants_r2_check {
            match check_r2_connection(&config).await {
                Ok(msg) => println!("{msg}"),
                Err(err) => {
                    eprintln!("Blad --check-r2: {err}");
                    ok = false;
                }
            }
        }
        if wants_pdp_check {
            match run_pdp_check(&config).await {
                Ok(msg) => println!("{msg}"),
                Err(err) => {
                    eprintln!("Blad --check-pdp: {err}");
                    ok = false;
                }
            }
        }
        std::process::exit(if ok { 0 } else { 1 });
    }

    init_tracing(config.log_json);

    let cities = Arc::new(
        CityRegistry::load(config.cities_config_path.as_deref())
            .expect("Nie udalo sie wczytac rejestru miast"),
    );
    let (storage, mut loaded_profiles) =
        StorageHandle::open(&config.db_path, config.store_raw_observations)
            .expect("Nie udalo sie otworzyc bazy SQLite");
    let storage = Arc::new(storage);
    let loaded_line_count = loaded_profiles.lines.len();
    let loaded_hub_count = loaded_profiles.hubs.len();
    let loaded_rail_count = loaded_profiles.rails.len();
    let corridors = Arc::new(CorridorIntelEngine::new(
        std::mem::take(&mut loaded_profiles.stop_segments),
        std::mem::take(&mut loaded_profiles.rail_hotspots),
    ));
    let quality = Arc::new(QualityCanaryEngine::new());
    let engine = Arc::new(AnalyticsEngine::new(loaded_profiles));
    let detours = Arc::new(DetourEngine::new(&config.db_path));
    if config.seed_demo {
        engine.seed_demo_data(jiff::Timestamp::now().as_millisecond());
        info!("Zasiano lokalne dane demonstracyjne (KILOMETR_SEED_DEMO=true)");
    }
    let health = Arc::new(SourceHealthRegistry::new());
    let target_r2_cities = if config.r2_enabled() {
        config.r2_target_cities(&cities).len()
    } else {
        0
    };
    let r2_status = Arc::new(R2PublisherStatus::new(
        config.r2_enabled(),
        config.r2_bucket.clone(),
        target_r2_cities,
    ));
    let started_at = Instant::now();

    info!(
        version = env!("CARGO_PKG_VERSION"),
        bind = %config.bind_addr,
        db = %config.db_path.display(),
        cities = cities.all.len(),
        loaded_line_profiles = loaded_line_count,
        loaded_hub_profiles = loaded_hub_count,
        loaded_rail_profiles = loaded_rail_count,
        store_raw_observations = config.store_raw_observations,
        r2_enabled = config.r2_enabled(),
        pdp_enabled = config.pdp_api_key.is_some(),
        "Start kilometr-api"
    );

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    spawn_background_tasks(
        config.clone(),
        cities.clone(),
        engine.clone(),
        detours.clone(),
        corridors.clone(),
        quality.clone(),
        storage.clone(),
        health.clone(),
        r2_status.clone(),
        started_at,
        shutdown_rx.clone(),
    );
    spawn_r2_publisher(
        config.clone(),
        cities.clone(),
        engine.clone(),
        detours.clone(),
        corridors.clone(),
        quality.clone(),
        storage.clone(),
        health.clone(),
        r2_status.clone(),
        started_at,
        shutdown_rx,
    );

    let state = Arc::new(AppState {
        config: config.clone(),
        cities,
        engine,
        detours,
        corridors,
        quality,
        storage,
        health,
        r2_status,
        started_at,
        total_requests: AtomicU64::new(0),
        rate_limiter: RateLimiter::new(config.rate_limit_rps, config.rate_limit_burst),
    });

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind(config.bind_addr)
        .await
        .expect("Nie mozna zbindowac adresu HTTP");

    info!("Nasluchuje na http://{}", config.bind_addr);

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal(shutdown_tx))
    .await
    .expect("Blad serwera HTTP");

    info!("Zakonczono kilometr-api");
}

async fn run_pdp_check(config: &AppConfig) -> Result<String, String> {
    let api_key = config
        .pdp_api_key
        .as_deref()
        .ok_or_else(|| "Brak zmiennej KILOMETR_PDP_API_KEY".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("KilometrAPI/1.0 (+https://kilometr.app)")
        .build()
        .map_err(|e| format!("Blad klienta HTTP: {e}"))?;
    let version = check_pdp_api(&client, &config.pdp_base_url, api_key).await?;
    Ok(format!(
        "PDP OK: base_url={}, data-version={version}",
        config.pdp_base_url
    ))
}

fn init_tracing(json: bool) {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("kilometr_api=info,tower_http=warn"));
    if json {
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .json()
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }
}

async fn shutdown_signal(tx: watch::Sender<bool>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    info!("Odebrano sygnal zamkniecia, zapisuje ostatni stan...");
    let _ = tx.send(true);
    // Krotka pauza na domkniecie batcha SQLite i wal_checkpoint.
    tokio::time::sleep(Duration::from_millis(300)).await;
}
