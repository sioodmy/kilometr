use std::collections::HashSet;
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;

use crate::cities::CityRegistry;

/// Konfiguracja serwera wczytywana ze zmiennych srodowiskowych.
/// Domyslne limity sa dobrane pod VPS Mikrus 3.5 (4 GB RAM, 40 GB dysku) oraz Raspberry Pi.
#[derive(Debug, Clone)]
pub struct AppConfig {
    pub bind_addr: SocketAddr,
    pub db_path: PathBuf,
    pub cities_config_path: Option<PathBuf>,
    pub zbiorkom_base_url: String,
    pub plk_updates_url: String,
    pub mpk_wroclaw_url: String,
    pub enable_collectors: bool,
    pub enable_kp_collector: bool,
    pub enable_rail_collector: bool,
    pub tier1_poll_secs: u64,
    pub tier2_poll_secs: u64,
    pub kp_poll_secs: u64,
    pub boost_poll_secs: u64,
    pub boost_ttl_secs: u64,
    pub rail_poll_secs: u64,
    pub collector_concurrency: usize,
    pub http_timeout_secs: u64,
    pub raw_retention_hours: i64,
    pub flush_interval_secs: u64,
    pub max_db_size_mb: u64,
    pub rate_limit_rps: u32,
    pub rate_limit_burst: u32,
    pub log_json: bool,
    /// Opcjonalna lista miast (oddzielona przecinkami) ograniczajaca polling przy testach lokalnych.
    pub only_cities: Option<Vec<String>>,
    /// Tryb lokalnego dema: zasiewa przykladowy profil historyczny i zator bez czekania na dane.
    pub seed_demo: bool,

    // Konfiguracja R2 S3 publishera i trybu Raspberry Pi.
    pub r2_account_id: Option<String>,
    pub r2_bucket: String,
    pub r2_access_key_id: Option<String>,
    pub r2_secret_access_key: Option<String>,
    pub r2_endpoint: Option<String>,
    pub r2_cities: Option<Vec<String>>,
    pub r2_live_interval_secs: u64,
    pub r2_night_live_interval_secs: u64,
    pub r2_profile_interval_secs: u64,
    pub r2_health_interval_secs: u64,
    pub r2_backup_interval_hours: u64,
    pub r2_backup_bucket: Option<String>,
    pub r2_backup_prefix: String,
    /// Gdy false, pomija zapis surowych wierszy do delay_observations (ochrona karty SD/pendrive).
    pub store_raw_observations: bool,

    // Konfiguracja oficjalnego API PKP PLK (PDP).
    pub pdp_api_key: Option<String>,
    pub pdp_base_url: String,
    pub pdp_poll_secs: u64,

    // Alerty, rozklad kolejowy pod wyliczanie opoznien mkuran.pl, pogoda, objazdy i selektywne miasta KP.
    pub alert_webhook_url: Option<String>,
    pub polska_gtfs_url: String,
    pub data_base_url: String,
    pub enable_detour_verifier: bool,
    pub enable_weather: bool,
    pub kp_cities: Option<Vec<String>>,
}

impl AppConfig {
    pub fn from_env() -> Self {
        let host = env::var("KILOMETR_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
        let port: u16 = env_parse("KILOMETR_PORT", 8080);
        let bind_addr = format!("{host}:{port}")
            .parse()
            .unwrap_or_else(|_| SocketAddr::from(([0, 0, 0, 0], 8080)));

        Self {
            bind_addr,
            db_path: PathBuf::from(
                env::var("KILOMETR_DB_PATH")
                    .unwrap_or_else(|_| "/data/kilometr-delays.db".to_string()),
            ),
            cities_config_path: env_opt_string("KILOMETR_CITIES_PATH").map(PathBuf::from),
            zbiorkom_base_url: env_opt_string("KILOMETR_ZBIORKOM_URL")
                .unwrap_or_else(|| "https://api.zbiorkom.live".to_string())
                .trim_end_matches('/')
                .to_string(),
            plk_updates_url: env_opt_string("KILOMETR_PLK_UPDATES_URL")
                .unwrap_or_else(|| "https://mkuran.pl/gtfs/polish_trains/updates.json".to_string()),
            mpk_wroclaw_url: env_opt_string("KILOMETR_MPK_WROCLAW_URL")
                .unwrap_or_else(|| "https://mpk.wroc.pl/bus_position".to_string()),
            enable_collectors: env_bool("KILOMETR_ENABLE_COLLECTORS", true),
            enable_kp_collector: env_bool("KILOMETR_ENABLE_KP_COLLECTOR", true),
            enable_rail_collector: env_bool("KILOMETR_ENABLE_RAIL_COLLECTOR", true),
            tier1_poll_secs: env_parse("KILOMETR_TIER1_POLL_SECS", 12),
            tier2_poll_secs: env_parse("KILOMETR_TIER2_POLL_SECS", 35),
            kp_poll_secs: env_parse("KILOMETR_KP_POLL_SECS", 55),
            boost_poll_secs: env_parse("KILOMETR_BOOST_POLL_SECS", 4),
            boost_ttl_secs: env_parse("KILOMETR_BOOST_TTL_SECS", 75),
            rail_poll_secs: env_parse("KILOMETR_RAIL_POLL_SECS", 35),
            collector_concurrency: env_parse("KILOMETR_COLLECTOR_CONCURRENCY", 10),
            http_timeout_secs: env_parse("KILOMETR_HTTP_TIMEOUT_SECS", 9),
            raw_retention_hours: env_parse("KILOMETR_RAW_RETENTION_HOURS", 48),
            flush_interval_secs: env_parse("KILOMETR_FLUSH_INTERVAL_SECS", 20),
            max_db_size_mb: env_parse("KILOMETR_MAX_DB_SIZE_MB", 4096),
            rate_limit_rps: env_parse("KILOMETR_RATE_LIMIT_RPS", 30),
            rate_limit_burst: env_parse("KILOMETR_RATE_LIMIT_BURST", 90),
            log_json: env_bool("KILOMETR_LOG_JSON", true),
            only_cities: env_csv_lowercase("KILOMETR_ONLY_CITIES"),
            seed_demo: env_bool("KILOMETR_SEED_DEMO", false),

            r2_account_id: env_opt_string("KILOMETR_R2_ACCOUNT_ID"),
            r2_bucket: env_opt_string("KILOMETR_R2_BUCKET")
                .unwrap_or_else(|| "kilometr-timetable".to_string()),
            r2_access_key_id: env_opt_string("KILOMETR_R2_ACCESS_KEY_ID"),
            r2_secret_access_key: env_opt_string("KILOMETR_R2_SECRET_ACCESS_KEY"),
            r2_endpoint: env_opt_string("KILOMETR_R2_ENDPOINT")
                .map(|s| s.trim_end_matches('/').to_string()),
            r2_cities: env_csv_lowercase("KILOMETR_R2_CITIES"),
            r2_live_interval_secs: env_parse("KILOMETR_R2_LIVE_INTERVAL_SECS", 180),
            r2_night_live_interval_secs: env_parse("KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS", 600),
            r2_profile_interval_secs: env_parse("KILOMETR_R2_PROFILE_INTERVAL_SECS", 21600),
            r2_health_interval_secs: env_parse("KILOMETR_R2_HEALTH_INTERVAL_SECS", 300),
            r2_backup_interval_hours: env_parse("KILOMETR_R2_BACKUP_INTERVAL_HOURS", 24),
            r2_backup_bucket: env_opt_string("KILOMETR_R2_BACKUP_BUCKET"),
            r2_backup_prefix: env_opt_string("KILOMETR_R2_BACKUP_PREFIX")
                .unwrap_or_else(|| "_private/backups".to_string())
                .trim_matches('/')
                .to_string(),
            store_raw_observations: env_bool("KILOMETR_STORE_RAW_OBSERVATIONS", true),

            pdp_api_key: env_opt_string("KILOMETR_PDP_API_KEY"),
            pdp_base_url: env_opt_string("KILOMETR_PDP_BASE_URL")
                .unwrap_or_else(|| "https://pdp-api.plk-sa.pl".to_string())
                .trim_end_matches('/')
                .to_string(),
            pdp_poll_secs: env_parse("KILOMETR_PDP_POLL_SECS", 120),

            alert_webhook_url: env_opt_string("KILOMETR_ALERT_WEBHOOK_URL"),
            polska_gtfs_url: env_opt_string("KILOMETR_POLSKA_GTFS_URL").unwrap_or_else(|| {
                "https://data.kilometr.app/polska/db/kilometr-gtfs-polska.db.gz".to_string()
            }),
            data_base_url: env_opt_string("KILOMETR_DATA_BASE_URL")
                .unwrap_or_else(|| "https://data.kilometr.app".to_string())
                .trim_end_matches('/')
                .to_string(),
            enable_detour_verifier: env_bool("KILOMETR_ENABLE_DETOUR_VERIFIER", true),
            enable_weather: env_bool("KILOMETR_ENABLE_WEATHER", true),
            kp_cities: env_csv_lowercase("KILOMETR_KP_CITIES"),
        }
    }

    pub fn r2_resolved_endpoint(&self) -> Option<String> {
        if let Some(ref ep) = self.r2_endpoint {
            return Some(ep.trim_end_matches('/').to_string());
        }
        self.r2_account_id
            .as_ref()
            .map(|acc| format!("https://{acc}.r2.cloudflarestorage.com"))
    }

    pub fn r2_enabled(&self) -> bool {
        self.r2_resolved_endpoint().is_some()
            && self.r2_access_key_id.is_some()
            && self.r2_secret_access_key.is_some()
    }

    pub fn r2_effective_backup_bucket(&self) -> &str {
        self.r2_backup_bucket.as_deref().unwrap_or(&self.r2_bucket)
    }

    /// Wyznacza liste miast publikowanych do R2: r2_cities, potem only_cities, domyslnie wszystkie Tier 1.
    pub fn r2_target_cities(&self, registry: &CityRegistry) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        if let Some(ref explicit) = self.r2_cities {
            for id in explicit {
                if registry.get(id).is_some() && seen.insert(id.clone()) {
                    out.push(id.clone());
                }
            }
            return out;
        }
        if let Some(ref only) = self.only_cities {
            for id in only {
                if registry.get(id).is_some() && seen.insert(id.clone()) {
                    out.push(id.clone());
                }
            }
            return out;
        }
        for c in registry.live_cities() {
            if c.tier == 1 && seen.insert(c.id.clone()) {
                out.push(c.id.clone());
            }
        }
        out
    }
}

fn env_opt_string(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn env_csv_lowercase(key: &str) -> Option<Vec<String>> {
    env::var(key)
        .ok()
        .map(|raw| {
            raw.split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty())
}

fn env_parse<T: std::str::FromStr>(key: &str, default: T) -> T {
    env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<T>().ok())
        .unwrap_or(default)
}

fn env_bool(key: &str, default: bool) -> bool {
    match env::var(key) {
        Ok(v) => matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        Err(_) => default,
    }
}
