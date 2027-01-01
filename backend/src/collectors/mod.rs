pub mod kiedyprzyjedzie;
pub mod mpk_wroclaw;
pub mod pdp_plk;
pub mod rail_plk;
pub mod rail_schedule;
pub mod weather;
pub mod zbiorkom;

use dashmap::DashMap;
use reqwest::Client;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Semaphore};
use tracing::{debug, info, warn};

use crate::alerting::{send_webhook, AlertEvent, AlertKind, AlertManager};
use crate::analytics::AnalyticsEngine;
use crate::cities::{CityConfig, CityRegistry};
use crate::config::AppConfig;
use crate::corridor_intel::{CorridorGraphView, CorridorIntelEngine};
use crate::detours::DetourEngine;
use crate::models::SourceHealthSummary;
use crate::quality_canary::QualityCanaryEngine;
use crate::r2_publisher::R2PublisherStatus;
use crate::storage::StorageHandle;

use self::kiedyprzyjedzie::KpCollectorCache;
use self::mpk_wroclaw::fetch_mpk_wroclaw_fallback;
use self::pdp_plk::{fetch_pdp_disruptions, fetch_pdp_operations, PdpOperationsOutcome};
use self::rail_plk::{fetch_plk_updates, RailFetchOutcome};
use self::rail_schedule::{polska_gtfs_db_path, RailScheduleIndex};
use self::weather::fetch_cities_weather;
use self::zbiorkom::{fetch_city_positions, fetch_city_rail_positions};

#[derive(Debug, Default, Clone)]
struct SourceState {
    attempts: u64,
    failures: u64,
    consecutive_failures: u32,
    backoff_until_ms: i64,
    last_success_ms: Option<i64>,
    last_error: Option<String>,
}

pub struct SourceHealthRegistry {
    states: DashMap<String, SourceState>,
}

impl SourceHealthRegistry {
    pub fn new() -> Self {
        Self {
            states: DashMap::new(),
        }
    }

    pub fn should_skip(&self, source: &str, now_ms: i64) -> bool {
        self.states
            .get(source)
            .map(|s| s.backoff_until_ms > now_ms)
            .unwrap_or(false)
    }

    pub fn record_ok(&self, source: &str, now_ms: i64) {
        self.states
            .entry(source.to_string())
            .and_modify(|s| {
                s.attempts += 1;
                s.consecutive_failures = 0;
                s.backoff_until_ms = 0;
                s.last_success_ms = Some(now_ms);
                s.last_error = None;
            })
            .or_insert(SourceState {
                attempts: 1,
                failures: 0,
                consecutive_failures: 0,
                backoff_until_ms: 0,
                last_success_ms: Some(now_ms),
                last_error: None,
            });
    }

    pub fn record_err(&self, source: &str, now_ms: i64, err: String) {
        self.states
            .entry(source.to_string())
            .and_modify(|s| {
                s.attempts += 1;
                s.failures += 1;
                s.consecutive_failures += 1;
                if s.consecutive_failures >= 3 {
                    let shift = (s.consecutive_failures - 3).min(3);
                    let backoff_sec = (45_i64 << shift).min(300);
                    s.backoff_until_ms = now_ms + backoff_sec * 1000;
                }
                s.last_error = Some(err.clone());
            })
            .or_insert(SourceState {
                attempts: 1,
                failures: 1,
                consecutive_failures: 1,
                backoff_until_ms: 0,
                last_success_ms: None,
                last_error: Some(err),
            });
    }

    pub fn snapshot(&self, now_ms: i64) -> Vec<SourceHealthSummary> {
        let mut out: Vec<SourceHealthSummary> = self
            .states
            .iter()
            .map(|entry| {
                let s = entry.value();
                SourceHealthSummary {
                    source: entry.key().clone(),
                    attempts: s.attempts,
                    failures: s.failures,
                    consecutive_failures: s.consecutive_failures,
                    circuit_open: s.backoff_until_ms > now_ms,
                    last_success_ms: s.last_success_ms,
                    last_error: s.last_error.clone(),
                }
            })
            .collect();
        out.sort_by(|a, b| a.source.cmp(&b.source));
        out
    }
}

fn should_poll_city(cfg: &AppConfig, city: &CityConfig) -> bool {
    if city.kp_prefix.is_some() {
        if !cfg.enable_kp_collector {
            return false;
        }
        if let Some(ref kp_list) = cfg.kp_cities {
            return kp_list.iter().any(|id| id == &city.id);
        }
        if let Some(ref only) = cfg.only_cities {
            return only.iter().any(|id| id == &city.id);
        }
        true
    } else if let Some(ref only) = cfg.only_cities {
        only.iter().any(|id| id == &city.id)
    } else {
        true
    }
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_background_tasks(
    config: Arc<AppConfig>,
    cities: Arc<CityRegistry>,
    engine: Arc<AnalyticsEngine>,
    detours: Arc<DetourEngine>,
    corridors: Arc<CorridorIntelEngine>,
    quality: Arc<QualityCanaryEngine>,
    storage: Arc<StorageHandle>,
    health: Arc<SourceHealthRegistry>,
    r2_status: Arc<R2PublisherStatus>,
    started_at: Instant,
    shutdown_rx: watch::Receiver<bool>,
) {
    // Task zrzutu batcha statystyk do SQLite i okresowej konserwacji dysku oraz RAM.
    {
        let cfg = config.clone();
        let eng = engine.clone();
        let cor = corridors.clone();
        let st = storage.clone();
        let mut rx = shutdown_rx.clone();
        tokio::spawn(async move {
            let mut flush_ticker =
                tokio::time::interval(Duration::from_secs(cfg.flush_interval_secs.max(5)));
            let mut maint_ticker = tokio::time::interval(Duration::from_secs(3600));
            flush_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            maint_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                tokio::select! {
                    _ = rx.changed() => {
                        let mut batch = eng.drain_persistence_batch();
                        let (seg_deltas, rail_deltas) = cor.drain_deltas();
                        batch.stop_segments.extend(seg_deltas);
                        batch.rail_hotspots.extend(rail_deltas);
                        st.send_batch(batch).await;
                        st.shutdown().await;
                        break;
                    }
                    _ = flush_ticker.tick() => {
                        let mut batch = eng.drain_persistence_batch();
                        let (seg_deltas, rail_deltas) = cor.drain_deltas();
                        batch.stop_segments.extend(seg_deltas);
                        batch.rail_hotspots.extend(rail_deltas);
                        st.send_batch(batch).await;
                    }
                    _ = maint_ticker.tick() => {
                        let now_sec = jiff::Timestamp::now().as_second();
                        let pruned = eng.prune_low_signal_in_memory_profiles(now_sec);
                        if pruned > 0 {
                            info!(pruned, "Wyczyszczono szumowe profile z pamieci RAM");
                        }
                        st.send_maintenance(cfg.raw_retention_hours, cfg.max_db_size_mb).await;
                    }
                }
            }
        });
    }

    if !config.enable_collectors {
        info!("Kolektory wylaczone (KILOMETR_ENABLE_COLLECTORS=false)");
        return;
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(config.http_timeout_secs.max(3)))
        .pool_max_idle_per_host(16)
        .user_agent("KilometrAPI/1.0 (+https://kilometr.app)")
        .build()
        .expect("reqwest client build");

    let sem = Arc::new(Semaphore::new(config.collector_concurrency.max(2)));
    let kp_cache = Arc::new(KpCollectorCache::new());
    let last_poll_ms: Arc<DashMap<String, i64>> = Arc::new(DashMap::new());

    // Task alertow o awariach zrodel, cichych degradacjach delay, canary i bledach R2.
    if let Some(webhook_url) = config.alert_webhook_url.clone() {
        let eng = engine.clone();
        let hlt = health.clone();
        let r2 = r2_status;
        let qual = quality.clone();
        let cfg_al = config.clone();
        let http = client.clone();
        let mut rx = shutdown_rx.clone();
        tokio::spawn(async move {
            let mut mgr = AlertManager::default();
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            let mut last_quality_alert_ms: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = rx.changed() => break,
                    _ = ticker.tick() => {
                        let now_ms = jiff::Timestamp::now().as_millisecond();
                        let sources = hlt.snapshot(now_ms);
                        let coverages = eng.city_delay_coverage(now_ms);
                        let r2_snap = r2.snapshot();
                        let events = mgr.evaluate(&sources, &coverages, &r2_snap, now_ms);
                        for ev in events {
                            if let Err(err) = send_webhook(&http, &webhook_url, &ev).await {
                                warn!(key = %ev.key, "Nie udalo sie wyslac webhooka alertu: {err}");
                            }
                        }
                        let _ = qual.export_report(
                            Vec::new(),
                            &cfg_al.db_path,
                            started_at.elapsed().as_secs(),
                            now_ms,
                        );
                        for (qkey, qmsg) in qual.alert_messages(now_ms) {
                            let prev = last_quality_alert_ms.get(&qkey).copied().unwrap_or(0);
                            if now_ms - prev < 30 * 60 * 1000 {
                                continue;
                            }
                            last_quality_alert_ms.insert(qkey.clone(), now_ms);
                            let ev = AlertEvent {
                                key: qkey.clone(),
                                kind: AlertKind::SilentDegradation,
                                source: qkey,
                                message: qmsg,
                            };
                            if let Err(err) = send_webhook(&http, &webhook_url, &ev).await {
                                warn!(key = %ev.key, "Nie udalo sie wyslac webhooka jakosci: {err}");
                            }
                        }
                    }
                }
            }
        });
    }

    // Task canary swiezosci manifest.json na data.kilometr.app (start po 45 s, potem co 30 min).
    {
        let cfg = config.clone();
        let reg = cities.clone();
        let qual = quality.clone();
        let http = client.clone();
        let mut rx = shutdown_rx.clone();
        let target_cities = cfg.r2_target_cities(&reg);
        if !target_cities.is_empty() {
            tokio::spawn(async move {
                tokio::select! {
                    _ = rx.changed() => return,
                    _ = tokio::time::sleep(Duration::from_secs(45)) => {}
                }
                let mut ticker = tokio::time::interval(Duration::from_secs(1800));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    let now_ms = jiff::Timestamp::now().as_millisecond();
                    qual.check_manifests(&http, &cfg.data_base_url, &target_cities, now_ms)
                        .await;
                    tokio::select! {
                        _ = rx.changed() => break,
                        _ = ticker.tick() => {}
                    }
                }
            });
        }
    }

    // Task pogody per miasto z Open-Meteo (raz po starcie, potem co 30 min).
    if config.enable_weather {
        let reg = cities.clone();
        let eng = engine.clone();
        let hlt = health.clone();
        let http = client.clone();
        let mut rx = shutdown_rx.clone();
        let tier1_cities: Vec<CityConfig> = reg
            .live_cities()
            .filter(|c| c.tier == 1)
            .cloned()
            .collect();
        if !tier1_cities.is_empty() {
            tokio::spawn(async move {
                // Krotka pauza na start sieci przed pierwszym zapytaniem.
                tokio::select! {
                    _ = rx.changed() => return,
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                }
                let mut ticker = tokio::time::interval(Duration::from_secs(1800));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    let now_ms = jiff::Timestamp::now().as_millisecond();
                    if !hlt.should_skip("open_meteo", now_ms) {
                        match fetch_cities_weather(&http, &tier1_cities, now_ms).await {
                            Ok(items) => {
                                let count = items.len();
                                for (city_id, snap) in items {
                                    eng.set_city_weather(&city_id, snap);
                                }
                                hlt.record_ok("open_meteo", now_ms);
                                debug!("Open-Meteo pogoda zaktualizowana dla {count} miast");
                            }
                            Err(err) => {
                                hlt.record_err("open_meteo", now_ms, err.clone());
                                warn!("Blad pobierania pogody Open-Meteo: {err}");
                            }
                        }
                    }
                    tokio::select! {
                        _ = rx.changed() => break,
                        _ = ticker.tick() => {}
                    }
                }
            });
        }
    }

    // Task odswiezania komunikatow (disruptions.json) i grafow GTFS pod weryfikacje objazdow 3x live.
    if config.enable_detour_verifier {
        let cfg = config.clone();
        let reg = cities.clone();
        let det = detours.clone();
        let http = Client::builder()
            .timeout(Duration::from_secs(45))
            .pool_max_idle_per_host(4)
            .user_agent("KilometrAPI-Detours/1.0 (+https://kilometr.app)")
            .build()
            .expect("reqwest detour client build");
        let mut rx = shutdown_rx.clone();
        let target_cities = cfg.r2_target_cities(&reg);
        if !target_cities.is_empty() {
            tokio::spawn(async move {
                tokio::select! {
                    _ = rx.changed() => return,
                    _ = tokio::time::sleep(Duration::from_secs(8)) => {}
                }
                let mut ticker = tokio::time::interval(Duration::from_secs(900));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    let mut total_candidates = 0usize;
                    for city_id in &target_cities {
                        if *rx.borrow() {
                            return;
                        }
                        let now_ms = jiff::Timestamp::now().as_millisecond();
                        match det
                            .refresh_city_from_r2(&http, &cfg.data_base_url, city_id, now_ms)
                            .await
                        {
                            Ok(n) => total_candidates += n,
                            Err(err) => {
                                debug!(city = %city_id, "Blad odswiezania objazdow: {err}");
                            }
                        }
                    }
                    info!(
                        cities = target_cities.len(),
                        candidates = total_candidates,
                        "Zsynchronizowano kandydatow objazdow z disruptions.json"
                    );
                    tokio::select! {
                        _ = rx.changed() => break,
                        _ = ticker.tick() => {}
                    }
                }
            });
        }
    }

    // Glowna petla adaptacyjnego schedulera miast (Tier 1/2/3 + demand-driven boost).
    {
        let cfg = config.clone();
        let reg = cities.clone();
        let eng = engine.clone();
        let det = detours.clone();
        let cor = corridors.clone();
        let qual = quality.clone();
        let hlt = health.clone();
        let http = client.clone();
        let mut rx = shutdown_rx.clone();

        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(2));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            info!(
                "Uruchomiono adaptacyjny scheduler dla {} miast live",
                reg.live_cities().count()
            );

            loop {
                tokio::select! {
                    _ = rx.changed() => break,
                    _ = ticker.tick() => {
                        let now_ms = jiff::Timestamp::now().as_millisecond();
                        for city in reg.live_cities() {
                            if !should_poll_city(&cfg, city) {
                                continue;
                            }
                            let boosted = eng.is_city_boosted(&city.id, now_ms, cfg.boost_ttl_secs);
                            let target_interval_secs = if boosted {
                                if city.kp_prefix.is_some() {
                                    cfg.boost_poll_secs.max(15)
                                } else {
                                    cfg.boost_poll_secs.max(3)
                                }
                            } else if city.kp_prefix.is_some() {
                                cfg.kp_poll_secs
                            } else if city.tier == 1 {
                                cfg.tier1_poll_secs
                            } else {
                                cfg.tier2_poll_secs
                            };

                            let prev = last_poll_ms.get(&city.id).map(|v| *v).unwrap_or(0);
                            if now_ms - prev < (target_interval_secs as i64) * 1000 {
                                continue;
                            }
                            let source_key = if city.kp_prefix.is_some() {
                                format!("kp:{}", city.id)
                            } else {
                                format!("zbiorkom:{}", city.id)
                            };
                            if hlt.should_skip(&source_key, now_ms) {
                                continue;
                            }

                            let Ok(permit) = sem.clone().try_acquire_owned() else {
                                break;
                            };
                            last_poll_ms.insert(city.id.clone(), now_ms);

                            let city_owned: CityConfig = city.clone();
                            let http_c = http.clone();
                            let cfg_c = cfg.clone();
                            let eng_c = eng.clone();
                            let det_c = det.clone();
                            let cor_c = cor.clone();
                            let qual_c = qual.clone();
                            let hlt_c = hlt.clone();
                            let kp_c = kp_cache.clone();

                            tokio::spawn(async move {
                                let _permit = permit;
                                poll_single_city(
                                    &http_c,
                                    &cfg_c,
                                    &city_owned,
                                    &eng_c,
                                    &det_c,
                                    &cor_c,
                                    &qual_c,
                                    &hlt_c,
                                    &kp_c,
                                )
                                .await;
                            });
                        }
                    }
                }
            }
        });
    }

    // Kolektor oficjalnego API PKP PLK (PDP): zrodlo glowne gdy ustawiono KILOMETR_PDP_API_KEY.
    if config.enable_rail_collector {
        if let Some(pdp_key) = config.pdp_api_key.clone() {
            let cfg = config.clone();
            let eng = engine.clone();
            let cor = corridors.clone();
            let hlt = health.clone();
            let http = client.clone();
            let mut rx = shutdown_rx.clone();

            tokio::spawn(async move {
                let poll_secs = cfg.pdp_poll_secs.max(30);
                let mut ops_ticker = tokio::time::interval(Duration::from_secs(poll_secs));
                let mut disr_ticker = tokio::time::interval(Duration::from_secs(300));
                ops_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                disr_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut last_dv: Option<String> = None;
                let mut last_full_ms: i64 = 0;

                info!(
                    base_url = %cfg.pdp_base_url,
                    poll_secs,
                    "Uruchomiono kolektor kolejowy PDP PKP PLK"
                );

                loop {
                    tokio::select! {
                        _ = rx.changed() => break,
                        _ = ops_ticker.tick() => {
                            let now_ms = jiff::Timestamp::now().as_millisecond();
                            if hlt.should_skip("pdp_plk", now_ms) {
                                continue;
                            }
                            // Co 15 min wymuszamy pelny zrzut, zeby wyczyscic zakonczone kursy.
                            let since = if now_ms - last_full_ms >= 900_000 {
                                None
                            } else {
                                last_dv.as_deref()
                            };
                            match fetch_pdp_operations(&http, &cfg.pdp_base_url, &pdp_key, since).await {
                                Ok(PdpOperationsOutcome::NotModified) => {
                                    hlt.record_ok("pdp_plk", now_ms);
                                    debug!("PDP operations bez zmian");
                                }
                                Ok(PdpOperationsOutcome::Updated {
                                    by_trip_id,
                                    by_number,
                                    data_version,
                                    is_incremental,
                                    timestamp_iso,
                                }) => {
                                    let count = by_trip_id.len();
                                    if !is_incremental {
                                        last_full_ms = now_ms;
                                    }
                                    if let Some(dv) = data_version.clone() {
                                        last_dv = Some(dv);
                                    }
                                    let trips_vec: Vec<_> = by_trip_id.values().cloned().collect();
                                    cor.observe_rail_trips(&trips_vec, now_ms);
                                    eng.ingest_rail_updates(
                                        by_trip_id,
                                        by_number,
                                        timestamp_iso,
                                        data_version.unwrap_or_default(),
                                        "pdp_plk",
                                        is_incremental,
                                        now_ms,
                                    );
                                    hlt.record_ok("pdp_plk", now_ms);
                                    debug!("PDP operations zaktualizowane: {count} indeksow (delta={is_incremental})");
                                }
                                Err(err) => {
                                    hlt.record_err("pdp_plk", now_ms, err.clone());
                                    warn!("Blad pobierania PDP operations: {err}");
                                }
                            }
                        }
                        _ = disr_ticker.tick() => {
                            let now_ms = jiff::Timestamp::now().as_millisecond();
                            if hlt.should_skip("pdp_plk_disruptions", now_ms) {
                                continue;
                            }
                            match fetch_pdp_disruptions(&http, &cfg.pdp_base_url, &pdp_key, now_ms).await {
                                Ok(list) => {
                                    let count = list.len();
                                    eng.ingest_rail_disruptions(list, now_ms);
                                    hlt.record_ok("pdp_plk_disruptions", now_ms);
                                    debug!("PDP disruptions zaktualizowane: {count}");
                                }
                                Err(err) => {
                                    hlt.record_err("pdp_plk_disruptions", now_ms, err.clone());
                                    warn!("Blad pobierania PDP disruptions: {err}");
                                }
                            }
                        }
                    }
                }
            });
        }

        // Indeks rozkladu kolejowego (raz na 24 h) do wyliczania realnych opoznien z mkuran.pl.
        let schedule_path = polska_gtfs_db_path(&config.db_path);
        let schedule_index = Arc::new(RailScheduleIndex::new(schedule_path));
        if schedule_index.db_path().exists() {
            let now_ms = jiff::Timestamp::now().as_millisecond();
            match schedule_index.reload_for_date(now_ms) {
                Ok(n) => info!(entries = n, "Zaladowano lokalny rozklad polska-gtfs.db"),
                Err(e) => warn!("Nie udalo sie wczytac lokalnego polska-gtfs.db: {e}"),
            }
        }
        {
            let sched = schedule_index.clone();
            let cfg = config.clone();
            let hlt = health.clone();
            let http = Client::builder()
                .timeout(Duration::from_secs(120))
                .user_agent("KilometrAPI/1.0 (+https://kilometr.app)")
                .build()
                .unwrap_or_else(|_| client.clone());
            let mut rx = shutdown_rx.clone();
            tokio::spawn(async move {
                tokio::select! {
                    _ = rx.changed() => return,
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                }
                let mut ticker = tokio::time::interval(Duration::from_secs(24 * 3600));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    let now_ms = jiff::Timestamp::now().as_millisecond();
                    if !hlt.should_skip("polska_gtfs", now_ms) {
                        match sched.refresh_from_url(&http, &cfg.polska_gtfs_url, now_ms).await {
                            Ok(_) => hlt.record_ok("polska_gtfs", now_ms),
                            Err(err) => {
                                hlt.record_err("polska_gtfs", now_ms, err.clone());
                                warn!("Blad odswiezania polska-gtfs.db: {err}");
                            }
                        }
                    }
                    tokio::select! {
                        _ = rx.changed() => break,
                        _ = ticker.tick() => {}
                    }
                }
            });
        }

        // Kolektor mkuran.pl: zrodlo glowne bez klucza PDP lub automatyczny zapas przy awarii PDP.
        let cfg = config.clone();
        let eng = engine.clone();
        let cor = corridors.clone();
        let hlt = health.clone();
        let http = client.clone();
        let sched = schedule_index;
        let mut rx = shutdown_rx;
        let pdp_configured = cfg.pdp_api_key.is_some();

        tokio::spawn(async move {
            let started_ms = jiff::Timestamp::now().as_millisecond();
            let mut ticker = tokio::time::interval(Duration::from_secs(cfg.rail_poll_secs.max(15)));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = rx.changed() => break,
                    _ = ticker.tick() => {
                        let now_ms = jiff::Timestamp::now().as_millisecond();
                        if pdp_configured {
                            let pdp_circuit_open = hlt.should_skip("pdp_plk", now_ms);
                            let pdp_fresh = eng.has_fresh_pdp_rail_data(
                                now_ms,
                                (cfg.pdp_poll_secs.max(30) as i64) * 3_000,
                            );
                            let warming_up = now_ms - started_ms < 30_000;
                            if !pdp_circuit_open && (pdp_fresh || warming_up) {
                                continue;
                            }
                        }
                        if hlt.should_skip("plk_updates", now_ms) {
                            continue;
                        }
                        let etag = eng.rail_etag();
                        match fetch_plk_updates(&http, &cfg.plk_updates_url, &etag).await {
                            Ok(RailFetchOutcome::NotModified) => {
                                hlt.record_ok("plk_updates", now_ms);
                                debug!("PLK updates 304 Not Modified");
                            }
                            Ok(RailFetchOutcome::Updated { mut by_trip_id, mut by_number, timestamp_iso, etag }) => {
                                let matched = sched.apply_delays_to_feed(&mut by_trip_id, &mut by_number, now_ms);
                                let count = by_trip_id.len();
                                let trips_vec: Vec<_> = by_trip_id.values().cloned().collect();
                                cor.observe_rail_trips(&trips_vec, now_ms);
                                eng.ingest_rail_updates(
                                    by_trip_id,
                                    by_number,
                                    timestamp_iso,
                                    etag,
                                    "mkuran_plk",
                                    false,
                                    now_ms,
                                );
                                hlt.record_ok("plk_updates", now_ms);
                                debug!("PLK updates zaktualizowane: {count} indeksow (z opoznieniem={matched})");
                            }
                            Err(err) => {
                                hlt.record_err("plk_updates", now_ms, err.clone());
                                warn!("Blad pobierania PLK updates: {err}");
                            }
                        }
                    }
                }
            }
        });
    }
}

#[allow(clippy::too_many_arguments)]
async fn poll_single_city(
    client: &Client,
    config: &AppConfig,
    city: &CityConfig,
    engine: &AnalyticsEngine,
    detours: &DetourEngine,
    corridors: &CorridorIntelEngine,
    quality: &QualityCanaryEngine,
    health: &SourceHealthRegistry,
    kp_cache: &KpCollectorCache,
) {
    let now_ms = jiff::Timestamp::now().as_millisecond();

    let observe_city_telemetry = |vehicles: &[crate::models::VehicleSnapshot]| {
        detours.observe_vehicles(&city.id, vehicles, now_ms);
        detours.with_city_graph(&city.id, |g| {
            let view = CorridorGraphView::from_gtfs(g);
            corridors.observe_vehicles(&city.id, vehicles, &view, now_ms);
        });
        let active_hours = detours.active_line_hours_with_modes(&city.id);
        if !active_hours.is_empty() {
            quality.observe_city_quality(&city.id, &active_hours, vehicles, now_ms);
        }
    };

    if city.kp_prefix.is_some() {
        let key = format!("kp:{}", city.id);
        match kp_cache.fetch_city_positions(client, city).await {
            Ok(vehicles) => {
                observe_city_telemetry(&vehicles);
                engine.ingest_city_vehicles(&city.id, vehicles, false, now_ms);
                health.record_ok(&key, now_ms);
            }
            Err(err) => {
                health.record_err(&key, now_ms, err.clone());
                debug!("Blad KP {}: {err}", city.id);
            }
        }
        return;
    }

    let key = format!("zbiorkom:{}", city.id);
    match fetch_city_positions(client, &config.zbiorkom_base_url, city).await {
        Ok(vehicles) => {
            observe_city_telemetry(&vehicles);
            engine.ingest_city_vehicles(&city.id, vehicles, false, now_ms);
            health.record_ok(&key, now_ms);
        }
        Err(err) => {
            health.record_err(&key, now_ms, err.clone());
            debug!("Blad zbiorkom {}: {err}", city.id);
            if city.direct_bus_position {
                match fetch_mpk_wroclaw_fallback(client, &config.mpk_wroclaw_url).await {
                    Ok(fallback_veh) => {
                        observe_city_telemetry(&fallback_veh);
                        engine.ingest_city_vehicles(&city.id, fallback_veh, false, now_ms);
                        health.record_ok("mpk_wroclaw_fallback", now_ms);
                    }
                    Err(mpk_err) => {
                        health.record_err("mpk_wroclaw_fallback", now_ms, mpk_err);
                    }
                }
            }
        }
    }

    if !city.rail_agencies.is_empty() {
        let rail_key = format!("zbiorkom_rail:{}", city.id);
        if !health.should_skip(&rail_key, now_ms) {
            match fetch_city_rail_positions(client, &config.zbiorkom_base_url, city).await {
                Ok(rail_vehicles) => {
                    engine.ingest_city_vehicles(&city.id, rail_vehicles, true, now_ms);
                    health.record_ok(&rail_key, now_ms);
                }
                Err(err) => {
                    health.record_err(&rail_key, now_ms, err);
                }
            }
        }
    }
}
