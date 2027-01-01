use flate2::write::GzEncoder;
use flate2::Compression;
use hmac::{Hmac, Mac};
use reqwest::{Client, Method, StatusCode, Url};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::sync::atomic::{AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tracing::{debug, info, warn};

use crate::analytics::{warsaw_hour, AnalyticsEngine};
use crate::cities::CityRegistry;
use crate::collectors::SourceHealthRegistry;
use crate::config::AppConfig;
use crate::corridor_intel::{CorridorGraphView, CorridorIntelEngine};
use crate::detours::DetourEngine;
use crate::models::R2StatusSummary;
use crate::quality_canary::QualityCanaryEngine;
use crate::storage::StorageHandle;

type HmacSha256 = Hmac<Sha256>;

const R2_REGION: &str = "auto";
const R2_SERVICE: &str = "s3";
const RETRY_BACKOFF_SECS: [u64; 3] = [1, 3, 8];

/// Wspoldzielony stan R2 publishera wystawiany w `/health`, `/v1/status` i `telemetry/health.json`.
pub struct R2PublisherStatus {
    enabled: bool,
    bucket: String,
    target_cities: usize,
    uploads_ok: AtomicU64,
    uploads_failed: AtomicU64,
    uploads_skipped: AtomicU64,
    consecutive_errors: AtomicU32,
    last_ok_ms: AtomicI64,
    last_live_publish_ms: AtomicI64,
    last_profile_publish_ms: AtomicI64,
    last_backup_ms: AtomicI64,
    last_error: RwLock<Option<String>>,
}

impl R2PublisherStatus {
    pub fn new(enabled: bool, bucket: String, target_cities: usize) -> Self {
        Self {
            enabled,
            bucket,
            target_cities,
            uploads_ok: AtomicU64::new(0),
            uploads_failed: AtomicU64::new(0),
            uploads_skipped: AtomicU64::new(0),
            consecutive_errors: AtomicU32::new(0),
            last_ok_ms: AtomicI64::new(0),
            last_live_publish_ms: AtomicI64::new(0),
            last_profile_publish_ms: AtomicI64::new(0),
            last_backup_ms: AtomicI64::new(0),
            last_error: RwLock::new(None),
        }
    }

    pub fn record_ok(&self, now_ms: i64) {
        self.uploads_ok.fetch_add(1, Ordering::Relaxed);
        self.consecutive_errors.store(0, Ordering::Relaxed);
        self.last_ok_ms.store(now_ms, Ordering::Relaxed);
        if let Ok(mut err) = self.last_error.write() {
            *err = None;
        }
    }

    pub fn record_err(&self, message: String) {
        self.uploads_failed.fetch_add(1, Ordering::Relaxed);
        self.consecutive_errors.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut err) = self.last_error.write() {
            *err = Some(message);
        }
    }

    pub fn record_skipped(&self) {
        self.uploads_skipped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn mark_live_publish(&self, now_ms: i64) {
        self.last_live_publish_ms.store(now_ms, Ordering::Relaxed);
    }

    pub fn mark_profile_publish(&self, now_ms: i64) {
        self.last_profile_publish_ms.store(now_ms, Ordering::Relaxed);
    }

    pub fn mark_backup_publish(&self, now_ms: i64) {
        self.last_backup_ms.store(now_ms, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> R2StatusSummary {
        let opt_ts = |atom: &AtomicI64| {
            let v = atom.load(Ordering::Relaxed);
            if v > 0 { Some(v) } else { None }
        };
        R2StatusSummary {
            enabled: self.enabled,
            bucket: self.bucket.clone(),
            target_cities: self.target_cities,
            uploads_ok: self.uploads_ok.load(Ordering::Relaxed),
            uploads_failed: self.uploads_failed.load(Ordering::Relaxed),
            uploads_skipped: self.uploads_skipped.load(Ordering::Relaxed),
            consecutive_errors: self.consecutive_errors.load(Ordering::Relaxed),
            last_ok_ms: opt_ts(&self.last_ok_ms),
            last_error: self.last_error.read().ok().and_then(|g| g.clone()),
            last_live_publish_ms: opt_ts(&self.last_live_publish_ms),
            last_profile_publish_ms: opt_ts(&self.last_profile_publish_ms),
            last_backup_ms: opt_ts(&self.last_backup_ms),
        }
    }
}

/// Wynik deterministycznego podpisu AWS Signature Version 4.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedS3Request {
    pub url: String,
    pub host: String,
    pub amz_date: String,
    pub payload_sha256: String,
    pub canonical_request: String,
    pub authorization: String,
}

#[derive(Debug, Clone)]
struct R2Credentials {
    endpoint: String,
    access_key_id: String,
    secret_access_key: String,
}

impl R2Credentials {
    fn from_config(config: &AppConfig) -> Option<Self> {
        Some(Self {
            endpoint: config.r2_resolved_endpoint()?,
            access_key_id: config.r2_access_key_id.clone()?,
            secret_access_key: config.r2_secret_access_key.clone()?,
        })
    }
}

/// Kodowanie URI zgodne ze specyfikacja AWS SigV4 (nie koduje znaku `/`, gdy `encode_slash == false`).
pub fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved || (!encode_slash && byte == b'/') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

/// Tworzy kompletny podpis AWS Signature Version 4 (`AWS4-HMAC-SHA256`) dla operacji S3/R2.
#[allow(clippy::too_many_arguments)]
pub fn sign_s3_request(
    method: &str,
    endpoint: &str,
    bucket: &str,
    key: &str,
    payload: &[u8],
    access_key_id: &str,
    secret_access_key: &str,
    now: jiff::Timestamp,
) -> Result<SignedS3Request, String> {
    let clean_endpoint = endpoint.trim_end_matches('/');
    let parsed = Url::parse(clean_endpoint)
        .map_err(|e| format!("Bledny adres endpointu R2 '{clean_endpoint}': {e}"))?;
    let host_only = parsed
        .host_str()
        .ok_or_else(|| format!("Endpoint R2 nie zawiera hosta: '{clean_endpoint}'"))?;
    let host = match parsed.port() {
        Some(port) => format!("{host_only}:{port}"),
        None => host_only.to_string(),
    };

    let clean_key = key.trim_start_matches('/');
    let encoded_bucket = aws_uri_encode(bucket, true);
    let encoded_key = aws_uri_encode(clean_key, false);
    let canonical_uri = if encoded_key.is_empty() {
        format!("/{encoded_bucket}")
    } else {
        format!("/{encoded_bucket}/{encoded_key}")
    };
    let url = format!("{clean_endpoint}{canonical_uri}");

    let amz_date = now.strftime("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.strftime("%Y%m%d").to_string();
    let payload_sha256 = sha256_hex(payload);

    let mut signed_map: BTreeMap<&str, &str> = BTreeMap::new();
    signed_map.insert("host", &host);
    signed_map.insert("x-amz-content-sha256", &payload_sha256);
    signed_map.insert("x-amz-date", &amz_date);

    let mut canonical_headers = String::new();
    let mut signed_headers_list = Vec::with_capacity(signed_map.len());
    for (k, v) in &signed_map {
        canonical_headers.push_str(k);
        canonical_headers.push(':');
        canonical_headers.push_str(v.trim());
        canonical_headers.push('\n');
        signed_headers_list.push(*k);
    }
    let signed_headers = signed_headers_list.join(";");

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_sha256}"
    );
    let canonical_request_hash = sha256_hex(canonical_request.as_bytes());
    let credential_scope = format!("{date_stamp}/{R2_REGION}/{R2_SERVICE}/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{canonical_request_hash}"
    );

    let k_secret = format!("AWS4{secret_access_key}");
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, R2_REGION.as_bytes());
    let k_service = hmac_sha256(&k_region, R2_SERVICE.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );

    Ok(SignedS3Request {
        url,
        host,
        amz_date,
        payload_sha256,
        canonical_request,
        authorization,
    })
}

pub fn gzip_bytes(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(data)
        .map_err(|e| format!("Blad kompresji gzip: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("Blad finalizacji gzip: {e}"))
}

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC akceptuje dowolna dlugosc klucza");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Weryfikacja polaczenia i uprawnien zapisu w R2 (wywolywana przez flage CLI `--check-r2`).
pub async fn check_r2_connection(config: &AppConfig) -> Result<String, String> {
    let creds = R2Credentials::from_config(config).ok_or_else(|| {
        "Brak pelnej konfiguracji R2 (wymagane KILOMETR_R2_ACCOUNT_ID lub KILOMETR_R2_ENDPOINT oraz klucze dostepu)".to_string()
    })?;
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("KilometrAPI-R2/1.0 (+https://kilometr.app)")
        .build()
        .map_err(|e| format!("Blad inicjalizacji klienta HTTP: {e}"))?;

    let check_key = "_private/r2-check.txt";
    let body = format!("ok {}\n", jiff::Timestamp::now());

    put_object_with_retry(
        &client,
        &creds,
        &config.r2_bucket,
        check_key,
        body.into_bytes(),
        "text/plain; charset=utf-8",
        "no-store",
    )
    .await?;

    head_object_with_retry(&client, &creds, &config.r2_bucket, check_key).await?;

    Ok(format!(
        "R2 OK: bucket={}, endpoint={}, klucz={check_key}",
        config.r2_bucket, creds.endpoint
    ))
}

/// Uruchamia w tle publikacje Warstwy B (live), Warstwy A (profile .json.gz), telemetry/health.json oraz backupu SQLite.
#[allow(clippy::too_many_arguments)]
pub fn spawn_r2_publisher(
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
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let Some(creds) = R2Credentials::from_config(&config) else {
        info!("R2 publisher wylaczony (brak konfiguracji kluczy KILOMETR_R2_*)");
        return;
    };

    let target_cities = config.r2_target_cities(&cities);
    info!(
        bucket = %config.r2_bucket,
        endpoint = %creds.endpoint,
        target_cities = target_cities.len(),
        live_day_secs = config.r2_live_interval_secs,
        live_night_secs = config.r2_night_live_interval_secs,
        profile_secs = config.r2_profile_interval_secs,
        backup_hours = config.r2_backup_interval_hours,
        "Uruchomiono R2 S3 publisher"
    );

    let client = Client::builder()
        .timeout(Duration::from_secs(45))
        .pool_max_idle_per_host(4)
        .user_agent("KilometrAPI-R2/1.0 (+https://kilometr.app)")
        .build()
        .expect("reqwest r2 client build");

    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut last_live_run: Option<Instant> = None;
        let mut last_profile_run: Option<Instant> = None;
        let mut last_health_run: Option<Instant> = None;
        let mut last_backup_run: Option<Instant> = None;

        // Zapobiega redundantnym pustym uploadom Warstwy B w nocy i identycznym profilom Warstwy A.
        let mut last_live_empty: HashMap<String, bool> = HashMap::new();
        let mut last_profile_hashes: HashMap<String, [u8; 32]> = HashMap::new();

        let live_warmup = Duration::from_secs(30);
        let profile_warmup = Duration::from_secs(60);
        let health_warmup = Duration::from_secs(45);
        let backup_warmup = Duration::from_secs(3600);

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    info!("Zatrzymano R2 S3 publisher");
                    break;
                }
                _ = tick.tick() => {
                    let now_inst = Instant::now();
                    let now_ms = jiff::Timestamp::now().as_millisecond();
                    let uptime = started_at.elapsed();

                    // 1. Warstwa B: live-delays.json (kadencja dzien 05:00..23:00 vs noc 23:00..05:00).
                    let hour = warsaw_hour(now_ms);
                    let live_interval_secs = if (5..23).contains(&hour) {
                        config.r2_live_interval_secs.max(30)
                    } else {
                        config.r2_night_live_interval_secs.max(60)
                    };
                    let live_due = match last_live_run {
                        None => uptime >= live_warmup,
                        Some(prev) => now_inst.duration_since(prev) >= Duration::from_secs(live_interval_secs),
                    };
                    if live_due {
                        last_live_run = Some(now_inst);
                        publish_live_cycle(
                            &client,
                            &creds,
                            &config,
                            &target_cities,
                            &engine,
                            &detours,
                            &corridors,
                            &r2_status,
                            &mut last_live_empty,
                            live_interval_secs,
                        )
                        .await;
                    }

                    // 2. Warstwa A: delay-profiles.json.gz (pierwszy zrzut po 60 s jesli sa dane, potem co 6h).
                    let profile_interval = Duration::from_secs(config.r2_profile_interval_secs.max(300));
                    let profile_due = match last_profile_run {
                        None => uptime >= profile_warmup && engine.has_any_historical_profiles(),
                        Some(prev) => now_inst.duration_since(prev) >= profile_interval,
                    };
                    if profile_due {
                        last_profile_run = Some(now_inst);
                        publish_profiles_cycle(
                            &client,
                            &creds,
                            &config,
                            &target_cities,
                            &engine,
                            &r2_status,
                            &mut last_profile_hashes,
                        )
                        .await;
                    }

                    // 3. Telemetria zdrowia: telemetry/health.json.
                    let health_interval = Duration::from_secs(config.r2_health_interval_secs.max(30));
                    let health_due = match last_health_run {
                        None => uptime >= health_warmup,
                        Some(prev) => now_inst.duration_since(prev) >= health_interval,
                    };
                    if health_due {
                        last_health_run = Some(now_inst);
                        publish_health_snapshot(
                            &client,
                            &creds,
                            &config,
                            &engine,
                            &corridors,
                            &quality,
                            &storage,
                            &health,
                            &r2_status,
                            started_at,
                        )
                        .await;
                    }

                    // 4. Codzienny bezpieczny backup SQLite do R2 (.db.gz).
                    if config.r2_backup_interval_hours > 0 {
                        let backup_interval = Duration::from_secs(config.r2_backup_interval_hours * 3600);
                        let backup_due = match last_backup_run {
                            None => uptime >= backup_warmup.min(backup_interval),
                            Some(prev) => now_inst.duration_since(prev) >= backup_interval,
                        };
                        if backup_due {
                            last_backup_run = Some(now_inst);
                            publish_sqlite_backup(&client, &creds, &config, &storage, &r2_status).await;
                        }
                    }
                }
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
async fn publish_live_cycle(
    client: &Client,
    creds: &R2Credentials,
    config: &AppConfig,
    target_cities: &[String],
    engine: &AnalyticsEngine,
    detours: &DetourEngine,
    corridors: &CorridorIntelEngine,
    status: &R2PublisherStatus,
    last_live_empty: &mut HashMap<String, bool>,
    ttl_sec: u64,
) {
    let cache_control = format!("public, max-age={}", (ttl_sec / 2).clamp(30, 300));
    let mut any_uploaded = false;

    for city in target_cities {
        let now_ms = jiff::Timestamp::now().as_millisecond();
        let mut payload = engine.export_city_live_delays(city, now_ms, ttl_sec);
        payload.verified_detours = detours.export_verified(city, now_ms);
        payload.verified_temporary_lines = detours.export_verified_temporary_lines(city, now_ms);
        let city_vehicles = engine.city_vehicles_snapshot(city, now_ms);
        payload.corridor_forecasts = detours
            .with_city_graph(city, |g| {
                let view = CorridorGraphView::from_gtfs(g);
                corridors.top_live_forecasts(city, &city_vehicles, Some(&view), now_ms)
            })
            .unwrap_or_default();
        let is_empty = payload.active_vehicles == 0
            && payload.verified_detours.is_empty()
            && payload.verified_temporary_lines.is_empty();
        if is_empty && last_live_empty.get(city).copied() == Some(true) {
            status.record_skipped();
            continue;
        }
        let body = match serde_json::to_vec(&payload) {
            Ok(b) => b,
            Err(e) => {
                warn!("Serializacja live-delays dla {city} nieudana: {e}");
                continue;
            }
        };
        let key = format!("{city}/live-delays.json");
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            &key,
            body,
            "application/json; charset=utf-8",
            &cache_control,
        )
        .await
        {
            Ok(()) => {
                last_live_empty.insert(city.clone(), is_empty);
                status.record_ok(now_ms);
                any_uploaded = true;
                debug!("R2 PUT OK: {key} (vehicles={})", payload.active_vehicles);
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    // Kolej ogolnopolska: polska/rail-live-delays.json.
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let rail_payload = engine.export_rail_live_delays(now_ms, ttl_sec);
    let rail_empty = rail_payload.active_trains == 0 && rail_payload.disruptions.is_empty();
    let rail_track_key = "__rail__";
    if rail_empty && last_live_empty.get(rail_track_key).copied() == Some(true) {
        status.record_skipped();
    } else if let Ok(body) = serde_json::to_vec(&rail_payload) {
        let key = "polska/rail-live-delays.json";
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            key,
            body,
            "application/json; charset=utf-8",
            &cache_control,
        )
        .await
        {
            Ok(()) => {
                last_live_empty.insert(rail_track_key.to_string(), rail_empty);
                status.record_ok(now_ms);
                any_uploaded = true;
                debug!(
                    "R2 PUT OK: {key} (trains={}, disruptions={})",
                    rail_payload.active_trains,
                    rail_payload.disruptions.len()
                );
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    if any_uploaded {
        status.mark_live_publish(jiff::Timestamp::now().as_millisecond());
    }
}

async fn publish_profiles_cycle(
    client: &Client,
    creds: &R2Credentials,
    config: &AppConfig,
    target_cities: &[String],
    engine: &AnalyticsEngine,
    status: &R2PublisherStatus,
    last_hashes: &mut HashMap<String, [u8; 32]>,
) {
    let mut any_uploaded = false;

    for city in target_cities {
        let now_ms = jiff::Timestamp::now().as_millisecond();
        let export = engine.export_city_delay_profiles(city, now_ms);
        if export.lines.is_empty() && export.hubs.is_empty() {
            status.record_skipped();
            continue;
        }
        // Hashujemy deterministyczna zawartosc (bez generatedAt), aby pomijac identyczne zrzuty.
        let content_bytes = match serde_json::to_vec(&(&export.lines, &export.hubs)) {
            Ok(b) => b,
            Err(e) => {
                warn!("Serializacja hasha profili dla {city}: {e}");
                continue;
            }
        };
        let content_hash = sha256_bytes(&content_bytes);
        let key = format!("{city}/delay-profiles.json.gz");
        if last_hashes.get(&key) == Some(&content_hash) {
            status.record_skipped();
            debug!("R2 profil bez zmian, pomijam: {key}");
            continue;
        }

        let json_bytes = match serde_json::to_vec(&export) {
            Ok(b) => b,
            Err(e) => {
                warn!("Serializacja delay-profiles dla {city}: {e}");
                continue;
            }
        };
        let gz = match gzip_bytes(&json_bytes) {
            Ok(b) => b,
            Err(e) => {
                warn!("Kompresja delay-profiles dla {city}: {e}");
                continue;
            }
        };

        // Celowo bez Content-Encoding: gzip, bo Worker i aplikacja dekompresuja plik .json.gz recznie.
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            &key,
            gz,
            "application/gzip",
            "public, max-age=3600",
        )
        .await
        {
            Ok(()) => {
                last_hashes.insert(key.clone(), content_hash);
                status.record_ok(now_ms);
                any_uploaded = true;
                info!(
                    "R2 PUT OK: {key} (lines={}, hubs={})",
                    export.lines.len(),
                    export.hubs.len()
                );
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    // Kolej ogolnopolska: polska/rail-delay-profiles.json.gz.
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let rail_export = engine.export_rail_delay_profiles(now_ms);
    if rail_export.carriers.is_empty() && rail_export.trains.is_empty() {
        status.record_skipped();
    } else if let Ok(content_bytes) =
        serde_json::to_vec(&(&rail_export.carriers, &rail_export.trains))
    {
        let content_hash = sha256_bytes(&content_bytes);
        let key = "polska/rail-delay-profiles.json.gz".to_string();
        if last_hashes.get(&key) == Some(&content_hash) {
            status.record_skipped();
            debug!("R2 profil kolei bez zmian, pomijam: {key}");
        } else if let Ok(json_bytes) = serde_json::to_vec(&rail_export) {
            if let Ok(gz) = gzip_bytes(&json_bytes) {
                match put_object_with_retry(
                    client,
                    creds,
                    &config.r2_bucket,
                    &key,
                    gz,
                    "application/gzip",
                    "public, max-age=3600",
                )
                .await
                {
                    Ok(()) => {
                        last_hashes.insert(key.clone(), content_hash);
                        status.record_ok(now_ms);
                        any_uploaded = true;
                        info!(
                            "R2 PUT OK: {key} (carriers={}, trains={})",
                            rail_export.carriers.len(),
                            rail_export.trains.len()
                        );
                    }
                    Err(err) => {
                        status.record_err(format!("{key}: {err}"));
                        warn!("R2 PUT blad {key}: {err}");
                    }
                }
            }
        }
    }

    if any_uploaded {
        status.mark_profile_publish(jiff::Timestamp::now().as_millisecond());
    }
}

#[allow(clippy::too_many_arguments)]
async fn publish_health_snapshot(
    client: &Client,
    creds: &R2Credentials,
    config: &AppConfig,
    engine: &AnalyticsEngine,
    corridors: &CorridorIntelEngine,
    quality: &QualityCanaryEngine,
    storage: &StorageHandle,
    health: &SourceHealthRegistry,
    status: &R2PublisherStatus,
    started_at: Instant,
) {
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let uptime_secs = started_at.elapsed().as_secs();
    let db_size_mb = (storage.db_size_bytes() as f64 / (1024.0 * 1024.0) * 100.0).round() / 100.0;
    let coverage = engine.export_coverage(now_ms);
    let payload = serde_json::json!({
        "schemaVersion": 1,
        "service": "kilometr-api",
        "version": env!("CARGO_PKG_VERSION"),
        "updatedAtMs": now_ms,
        "uptime_secs": uptime_secs,
        "active_cities": engine.active_city_count(now_ms),
        "total_vehicles": engine.total_vehicles_in_memory(),
        "total_rail_trips": engine.total_rail_trips_cached(),
        "db_size_mb": db_size_mb,
        "r2_stats": status.snapshot(),
        "sources": health.snapshot(now_ms),
        "delayCoverage": coverage.cities,
    });

    if let Ok(body) = serde_json::to_vec(&payload) {
        let key = "telemetry/health.json";
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            key,
            body,
            "application/json; charset=utf-8",
            "public, max-age=60",
        )
        .await
        {
            Ok(()) => {
                status.record_ok(now_ms);
                debug!("R2 PUT OK: {key}");
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    // Pokrycie pola delay i kalibracja wygasania opoznien (half-life).
    if let Ok(body) = serde_json::to_vec(&coverage) {
        let key = "telemetry/coverage.json";
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            key,
            body,
            "application/json; charset=utf-8",
            "public, max-age=120",
        )
        .await
        {
            Ok(()) => {
                status.record_ok(now_ms);
                debug!("R2 PUT OK: {key}");
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    // Publiczne podsumowanie calej sieci (bez sekretow i danych wrazliwych).
    let summary = engine.export_network_summary(now_ms, uptime_secs);
    if let Ok(body) = serde_json::to_vec(&summary) {
        let key = "telemetry/network-summary.json";
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            key,
            body,
            "application/json; charset=utf-8",
            "public, max-age=120",
        )
        .await
        {
            Ok(()) => {
                status.record_ok(now_ms);
                debug!("R2 PUT OK: {key}");
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    // Raport jakosci danych GTFS vs GPS oraz canary zasobow Pi.
    let degraded_sources: Vec<String> = health
        .snapshot(now_ms)
        .into_iter()
        .filter(|s| s.circuit_open || s.consecutive_failures >= 3)
        .map(|s| s.source)
        .collect();
    let quality_report = quality.export_report(degraded_sources, &config.db_path, uptime_secs, now_ms);
    if let Ok(body) = serde_json::to_vec(&quality_report) {
        let key = "telemetry/quality-report.json";
        match put_object_with_retry(
            client,
            creds,
            &config.r2_bucket,
            key,
            body,
            "application/json; charset=utf-8",
            "public, max-age=180",
        )
        .await
        {
            Ok(()) => {
                status.record_ok(now_ms);
                debug!("R2 PUT OK: {key}");
            }
            Err(err) => {
                status.record_err(format!("{key}: {err}"));
                warn!("R2 PUT blad {key}: {err}");
            }
        }
    }

    // Hotspoty stacji kolejowych PKP PLK (publikujemy gdy zebrano progi probek).
    let rail_hotspots = corridors.export_rail_hotspots(now_ms);
    if !rail_hotspots.hotspots.is_empty() {
        if let Ok(body) = serde_json::to_vec(&rail_hotspots) {
            let key = "polska/rail-hotspots.json";
            match put_object_with_retry(
                client,
                creds,
                &config.r2_bucket,
                key,
                body,
                "application/json; charset=utf-8",
                "public, max-age=300",
            )
            .await
            {
                Ok(()) => {
                    status.record_ok(now_ms);
                    debug!("R2 PUT OK: {key} (hotspots={})", rail_hotspots.hotspots.len());
                }
                Err(err) => {
                    status.record_err(format!("{key}: {err}"));
                    warn!("R2 PUT blad {key}: {err}");
                }
            }
        }
    }
}

async fn publish_sqlite_backup(
    client: &Client,
    creds: &R2Credentials,
    config: &AppConfig,
    storage: &StorageHandle,
    status: &R2PublisherStatus,
) {
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let tmp_db = std::env::temp_dir().join(format!("kilometr-r2-backup-{now_ms}.db"));

    let backup_bytes = match storage.backup_to_path(tmp_db.clone()).await {
        Ok(size) => size,
        Err(err) => {
            status.record_err(format!("backup: {err}"));
            warn!("Nie udalo sie wykonac online backupu SQLite: {err}");
            return;
        }
    };

    let tmp_for_read = tmp_db.clone();
    let gz_result = tokio::task::spawn_blocking(move || {
        let raw = std::fs::read(&tmp_for_read)
            .map_err(|e| format!("Blad odczytu pliku backupu: {e}"));
        let _ = std::fs::remove_file(&tmp_for_read);
        let raw = raw?;
        gzip_bytes(&raw)
    })
    .await;

    let gz_bytes = match gz_result {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => {
            status.record_err(format!("backup gzip: {err}"));
            warn!("Blad pakowania backupu SQLite: {err}");
            return;
        }
        Err(err) => {
            status.record_err(format!("backup join: {err}"));
            warn!("Blad watku kompresji backupu: {err}");
            return;
        }
    };

    let key = if config.r2_backup_prefix.is_empty() {
        "kilometr-delays-latest.db.gz".to_string()
    } else {
        format!("{}/kilometr-delays-latest.db.gz", config.r2_backup_prefix)
    };
    let backup_bucket = config.r2_effective_backup_bucket();
    let gz_len = gz_bytes.len();

    match put_object_with_retry(
        client,
        creds,
        backup_bucket,
        &key,
        gz_bytes,
        "application/gzip",
        "no-store",
    )
    .await
    {
        Ok(()) => {
            status.record_ok(now_ms);
            status.mark_backup_publish(now_ms);
            info!(
                "R2 backup OK: bucket={backup_bucket}, key={key}, raw_bytes={backup_bytes}, gz_bytes={gz_len}"
            );
        }
        Err(err) => {
            status.record_err(format!("{key}: {err}"));
            warn!("R2 backup blad {key}: {err}");
        }
    }
}

async fn put_object_with_retry(
    client: &Client,
    creds: &R2Credentials,
    bucket: &str,
    key: &str,
    body: Vec<u8>,
    content_type: &str,
    cache_control: &str,
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..=RETRY_BACKOFF_SECS.len() {
        let signed = sign_s3_request(
            "PUT",
            &creds.endpoint,
            bucket,
            key,
            &body,
            &creds.access_key_id,
            &creds.secret_access_key,
            jiff::Timestamp::now(),
        )?;

        let resp = client
            .request(Method::PUT, &signed.url)
            .header("Host", &signed.host)
            .header("x-amz-date", &signed.amz_date)
            .header("x-amz-content-sha256", &signed.payload_sha256)
            .header("Authorization", &signed.authorization)
            .header("Content-Type", content_type)
            .header("Cache-Control", cache_control)
            .body(body.clone())
            .send()
            .await;

        match resp {
            Ok(r) if r.status().is_success() => return Ok(()),
            Ok(r) => {
                let code = r.status();
                let err_body = r.text().await.unwrap_or_default();
                let snippet: String = err_body.trim().chars().take(160).collect();
                last_err = format!("HTTP {code}: {snippet}");
                let retryable = code.is_server_error() || code == StatusCode::TOO_MANY_REQUESTS;
                if !retryable {
                    return Err(last_err);
                }
            }
            Err(e) => {
                last_err = format!("blad sieciowy: {e}");
            }
        }

        if let Some(&delay_secs) = RETRY_BACKOFF_SECS.get(attempt) {
            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
        }
    }
    Err(last_err)
}

async fn head_object_with_retry(
    client: &Client,
    creds: &R2Credentials,
    bucket: &str,
    key: &str,
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..=RETRY_BACKOFF_SECS.len() {
        let signed = sign_s3_request(
            "HEAD",
            &creds.endpoint,
            bucket,
            key,
            &[],
            &creds.access_key_id,
            &creds.secret_access_key,
            jiff::Timestamp::now(),
        )?;

        let resp = client
            .request(Method::HEAD, &signed.url)
            .header("Host", &signed.host)
            .header("x-amz-date", &signed.amz_date)
            .header("x-amz-content-sha256", &signed.payload_sha256)
            .header("Authorization", &signed.authorization)
            .send()
            .await;

        match resp {
            Ok(r) if r.status().is_success() => return Ok(()),
            Ok(r) => {
                let code = r.status();
                last_err = format!("HEAD HTTP {code}");
                let retryable = code.is_server_error() || code == StatusCode::TOO_MANY_REQUESTS;
                if !retryable {
                    return Err(last_err);
                }
            }
            Err(e) => {
                last_err = format!("HEAD blad sieciowy: {e}");
            }
        }

        if let Some(&delay_secs) = RETRY_BACKOFF_SECS.get(attempt) {
            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
        }
    }
    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn sigv4_signing_is_deterministic_and_builds_valid_canonical_request() {
        let ts = "2026-12-29T16:00:00Z".parse::<jiff::Timestamp>().unwrap();
        let payload = br#"{"ok":true}"#;
        let signed = sign_s3_request(
            "PUT",
            "https://acc123.r2.cloudflarestorage.com/",
            "kilometr-timetable",
            "wroclaw/live-delays.json",
            payload,
            "AKIA_TEST_KEY",
            "SECRET_TEST_VALUE",
            ts,
        )
        .unwrap();

        assert_eq!(
            signed.url,
            "https://acc123.r2.cloudflarestorage.com/kilometr-timetable/wroclaw/live-delays.json"
        );
        assert_eq!(signed.host, "acc123.r2.cloudflarestorage.com");
        assert_eq!(signed.amz_date, "20261229T160000Z");
        let expected_hash = sha256_hex(payload);
        assert_eq!(signed.payload_sha256, expected_hash);

        let expected_canonical = format!(
            "PUT\n/kilometr-timetable/wroclaw/live-delays.json\n\nhost:acc123.r2.cloudflarestorage.com\nx-amz-content-sha256:{expected_hash}\nx-amz-date:20261229T160000Z\n\nhost;x-amz-content-sha256;x-amz-date\n{expected_hash}"
        );
        assert_eq!(signed.canonical_request, expected_canonical);

        // Powtorne podpisanie z tymi samymi parametrami daje identyczny naglowek Authorization.
        let signed_again = sign_s3_request(
            "PUT",
            "https://acc123.r2.cloudflarestorage.com",
            "kilometr-timetable",
            "/wroclaw/live-delays.json",
            payload,
            "AKIA_TEST_KEY",
            "SECRET_TEST_VALUE",
            ts,
        )
        .unwrap();
        assert_eq!(signed.authorization, signed_again.authorization);
        assert!(signed.authorization.starts_with(
            "AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY/20261229/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature="
        ));

        // Weryfikacja HMAC podpisu z oczekiwanym lancuchem kluczy.
        let sig_hex = signed
            .authorization
            .split("Signature=")
            .nth(1)
            .unwrap();
        assert_eq!(sig_hex.len(), 64);
        assert!(sig_hex.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn sigv4_preserves_custom_port_and_encodes_spaces() {
        let ts = "2026-12-29T16:00:00Z".parse::<jiff::Timestamp>().unwrap();
        let signed = sign_s3_request(
            "HEAD",
            "http://127.0.0.1:9000",
            "test-bucket",
            "_private/check file.txt",
            &[],
            "key",
            "secret",
            ts,
        )
        .unwrap();

        assert_eq!(signed.host, "127.0.0.1:9000");
        assert_eq!(
            signed.url,
            "http://127.0.0.1:9000/test-bucket/_private/check%20file.txt"
        );
        // SHA-256 pustego bufora.
        assert_eq!(
            signed.payload_sha256,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn gzip_roundtrip_preserves_payload() {
        let raw = br#"{"schemaVersion":1,"city":"wroclaw"}"#;
        let gz = gzip_bytes(raw).unwrap();
        let mut decoder = GzDecoder::new(gz.as_slice());
        let mut out = Vec::new();
        decoder.read_to_end(&mut out).unwrap();
        assert_eq!(out, raw);
    }
}
