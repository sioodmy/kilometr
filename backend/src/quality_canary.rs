use dashmap::DashMap;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::time::Duration;
use tokio::task::JoinSet;
use tracing::debug;

use crate::models::{
    GhostLineIssue, ManifestFreshnessEntry, PiResourceSummary, QualityReportExport,
    ScheduleShiftIssue, VehicleSnapshot,
};

/// Minimalna liczba pojazdow GPS w miescie, aby sprawdzac linie widma.
const MIN_ACTIVE_VEHICLES_FOR_GHOST: usize = 15;
/// Margines od pierwszego i ostatniego odjazdu w GTFS [s] (15 min).
const ACTIVE_WINDOW_MARGIN_SEC: i32 = 900;
/// Minimalny czas utrzymywania sie problemu, zanim trafi do raportu [ms] (30 min).
const ISSUE_PERSISTENCE_MS: i64 = 30 * 60 * 1000;
/// Maksymalny czas braku aktualizacji wpisu przesuniecia rozkladu [ms] (15 min).
const SHIFT_STALE_MS: i64 = 15 * 60 * 1000;
/// Minimalna liczba pojazdow z `delay_sec` potrzebna do oceny przesuniecia linii.
const MIN_VEHICLES_FOR_SHIFT: usize = 3;
/// Progi uruchomienia detekcji przesuniecia mediany opoznien [s].
const SHIFT_TRIGGER_LATE_SEC: i32 = 240;
const SHIFT_TRIGGER_EARLY_SEC: i32 = -180;
/// Zakres histerezy, w ktorym czyscimy wpis przesuniecia [s]: (-120..180).
const SHIFT_CLEAR_LOW_SEC: i32 = -120;
const SHIFT_CLEAR_HIGH_SEC: i32 = 180;
/// Progi swiezosci `manifest.json` [h].
const MANIFEST_STALE_MAJOR_HOURS: f64 = 36.0;
const MANIFEST_STALE_MINOR_HOURS: f64 = 48.0;
const MANIFEST_ALERT_HOURS: f64 = 48.0;
/// Prog alarmu pamieci procesu `kilometr-api` [MB].
const RSS_ALERT_MB: u64 = 3200;
/// Timeout pojedynczego zapytania canary `manifest.json`.
const MANIFEST_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Maksymalna liczba rownoleglych zapytan canary (ochrona RAM i gniazd na RPi).
const MANIFEST_CONCURRENCY: usize = 4;

const MAJOR_CITIES: &[&str] = &[
    "bialystok",
    "bydgoszcz",
    "czestochowa",
    "gdansk",
    "gdynia",
    "gliwice",
    "gorzow",
    "gzm",
    "katowice",
    "kielce",
    "krakow",
    "lodz",
    "lublin",
    "olsztyn",
    "opole",
    "poznan",
    "radom",
    "rzeszow",
    "sosnowiec",
    "szczecin",
    "torun",
    "trojmiasto",
    "warszawa",
    "wroclaw",
    "zielona-gora",
];

#[derive(Debug, Clone)]
struct GhostState {
    mode: String,
    active_city_vehicles: u32,
    first_missing_ms: i64,
}

#[derive(Debug, Clone)]
struct ShiftState {
    mode: String,
    sign: i8,
    median_delay_sec: i32,
    sample_vehicles: u32,
    first_shift_ms: i64,
    last_observed_ms: i64,
}

/// Silnik canary jakosci danych: linie widma, przesuniecia rozkladu, swiezosc manifestow i zasoby Pi.
pub struct QualityCanaryEngine {
    ghosts: DashMap<(String, String), GhostState>,
    shifts: DashMap<(String, String), ShiftState>,
    manifests: DashMap<String, ManifestFreshnessEntry>,
}

impl Default for QualityCanaryEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl QualityCanaryEngine {
    pub fn new() -> Self {
        Self {
            ghosts: DashMap::new(),
            shifts: DashMap::new(),
            manifests: DashMap::new(),
        }
    }

    /// Aktualizuje stan linii widm oraz systematycznych przesuniec rozkladu dla jednego miasta.
    pub fn observe_city_quality(
        &self,
        city: &str,
        active_gtfs_lines: &HashMap<String, (String, i32, i32)>,
        vehicles: &[VehicleSnapshot],
        now_ms: i64,
    ) {
        let mut vehicles_per_line: HashMap<String, (String, usize, Vec<i32>)> = HashMap::new();
        for v in vehicles {
            let line = normalize_line(&v.line);
            if line.is_empty() {
                continue;
            }
            let entry = vehicles_per_line
                .entry(line)
                .or_insert_with(|| (v.mode.clone(), 0, Vec::new()));
            if entry.0.is_empty() && !v.mode.is_empty() {
                entry.0 = v.mode.clone();
            }
            entry.1 += 1;
            if let Some(d) = v.delay_sec {
                entry.2.push(d);
            }
        }

        // Ochrona przed falszywymi alarmami podczas awarii API lub w nocy.
        if vehicles.len() < MIN_ACTIVE_VEHICLES_FOR_GHOST {
            self.ghosts.retain(|(c, _), _| c != city);
        } else {
            let now_sec = warsaw_second_of_day(now_ms);
            let active_city_vehicles = vehicles.len() as u32;
            let mut active_now: HashSet<String> = HashSet::new();

            for (raw_line, (mode, first_dep_sec, last_dep_sec)) in active_gtfs_lines {
                let line = normalize_line(raw_line);
                if line.is_empty() {
                    continue;
                }
                let start = first_dep_sec.saturating_add(ACTIVE_WINDOW_MARGIN_SEC);
                let end = last_dep_sec.saturating_sub(ACTIVE_WINDOW_MARGIN_SEC);
                if start >= end || now_sec <= start || now_sec >= end {
                    continue;
                }
                active_now.insert(line.clone());

                let key = (city.to_string(), line.clone());
                let has_gps = vehicles_per_line
                    .get(&line)
                    .map(|(_, count, _)| *count > 0)
                    .unwrap_or(false);

                if has_gps {
                    self.ghosts.remove(&key);
                } else {
                    self.ghosts
                        .entry(key)
                        .and_modify(|st| {
                            if !mode.is_empty() {
                                st.mode = mode.clone();
                            }
                            st.active_city_vehicles = active_city_vehicles;
                        })
                        .or_insert(GhostState {
                            mode: mode.clone(),
                            active_city_vehicles,
                            first_missing_ms: now_ms,
                        });
                }
            }

            self.ghosts
                .retain(|(c, l), _| c != city || active_now.contains(l));
        }

        for (line, (mode, _, mut delays)) in vehicles_per_line {
            if delays.len() < MIN_VEHICLES_FOR_SHIFT {
                continue;
            }
            let median = compute_median(&mut delays);
            let sample_vehicles = delays.len() as u32;
            let resolved_mode = if !mode.is_empty() {
                mode
            } else {
                active_gtfs_lines
                    .get(&line)
                    .map(|(m, _, _)| m.clone())
                    .unwrap_or_default()
            };
            let key = (city.to_string(), line);

            let sign = if median >= SHIFT_TRIGGER_LATE_SEC {
                1
            } else if median <= SHIFT_TRIGGER_EARLY_SEC {
                -1
            } else {
                0
            };

            if sign != 0 {
                self.shifts
                    .entry(key)
                    .and_modify(|st| {
                        st.mode = resolved_mode.clone();
                        st.median_delay_sec = median;
                        st.sample_vehicles = sample_vehicles;
                        st.last_observed_ms = now_ms;
                        if st.sign != sign {
                            st.sign = sign;
                            st.first_shift_ms = now_ms;
                        }
                    })
                    .or_insert(ShiftState {
                        mode: resolved_mode,
                        sign,
                        median_delay_sec: median,
                        sample_vehicles,
                        first_shift_ms: now_ms,
                        last_observed_ms: now_ms,
                    });
            } else if (SHIFT_CLEAR_LOW_SEC..SHIFT_CLEAR_HIGH_SEC).contains(&median) {
                self.shifts.remove(&key);
            } else if let Some(mut st) = self.shifts.get_mut(&key) {
                // Pasmo histerezy: aktualizujemy ostatni pomiar bez resetu czasu trwania.
                st.median_delay_sec = median;
                st.sample_vehicles = sample_vehicles;
                st.last_observed_ms = now_ms;
            }
        }

        self.shifts
            .retain(|(c, _), st| c != city || now_ms.saturating_sub(st.last_observed_ms) <= SHIFT_STALE_MS);
    }

    /// Sprawdza swiezosc `{data_base_url}/{city}/manifest.json` dla listy miast.
    pub async fn check_manifests(
        &self,
        client: &reqwest::Client,
        data_base_url: &str,
        cities: &[String],
        now_ms: i64,
    ) {
        let base = data_base_url.trim_end_matches('/');
        for chunk in cities.chunks(MANIFEST_CONCURRENCY) {
            let mut set = JoinSet::new();
            for city in chunk {
                let client = client.clone();
                let url = format!("{base}/{city}/manifest.json");
                let city = city.clone();
                set.spawn(async move {
                    let resp = client
                        .get(&url)
                        .timeout(MANIFEST_REQUEST_TIMEOUT)
                        .send()
                        .await;
                    let entry = match resp {
                        Ok(r) if r.status().is_success() => match r.text().await {
                            Ok(body) => parse_manifest_freshness(&city, &body, now_ms),
                            Err(err) => error_manifest_entry(
                                &city,
                                now_ms,
                                format!("Blad odczytu tresci: {err}"),
                            ),
                        },
                        Ok(r) => {
                            error_manifest_entry(&city, now_ms, format!("HTTP {}", r.status()))
                        }
                        Err(err) => {
                            error_manifest_entry(&city, now_ms, format!("Blad zadania: {err}"))
                        }
                    };
                    (city, entry)
                });
            }

            while let Some(joined) = set.join_next().await {
                match joined {
                    Ok((city, entry)) => {
                        self.manifests.insert(city, entry);
                    }
                    Err(err) => {
                        debug!(error = %err, "Zadanie canary manifest.json zostalo przerwane");
                    }
                }
            }
        }
    }

    /// Eksportuje pelny raport jakosci danych i zasobow Raspberry Pi.
    pub fn export_report(
        &self,
        degraded_sources: Vec<String>,
        db_path: &Path,
        uptime_secs: u64,
        now_ms: i64,
    ) -> QualityReportExport {
        let mut ghost_lines = Vec::new();
        for entry in self.ghosts.iter() {
            let (city, line) = entry.key();
            let st = entry.value();
            let elapsed = now_ms.saturating_sub(st.first_missing_ms);
            if elapsed >= ISSUE_PERSISTENCE_MS {
                ghost_lines.push(GhostLineIssue {
                    city: city.clone(),
                    line: line.clone(),
                    mode: st.mode.clone(),
                    active_city_vehicles: st.active_city_vehicles,
                    minutes_missing: (elapsed / 60_000).max(0) as u32,
                });
            }
        }
        ghost_lines.sort_by(|a, b| {
            b.minutes_missing
                .cmp(&a.minutes_missing)
                .then_with(|| a.city.cmp(&b.city))
                .then_with(|| a.line.cmp(&b.line))
        });

        let mut schedule_shifts = Vec::new();
        for entry in self.shifts.iter() {
            let (city, line) = entry.key();
            let st = entry.value();
            let elapsed = now_ms.saturating_sub(st.first_shift_ms);
            if elapsed >= ISSUE_PERSISTENCE_MS {
                schedule_shifts.push(ScheduleShiftIssue {
                    city: city.clone(),
                    line: line.clone(),
                    mode: st.mode.clone(),
                    median_delay_sec: st.median_delay_sec,
                    sample_vehicles: st.sample_vehicles,
                    minutes_persistent: (elapsed / 60_000).max(0) as u32,
                });
            }
        }
        schedule_shifts.sort_by(|a, b| {
            b.median_delay_sec
                .abs()
                .cmp(&a.median_delay_sec.abs())
                .then_with(|| a.city.cmp(&b.city))
                .then_with(|| a.line.cmp(&b.line))
        });

        let mut manifest_freshness: Vec<ManifestFreshnessEntry> =
            self.manifests.iter().map(|e| e.value().clone()).collect();
        manifest_freshness.sort_by(|a, b| a.city.cmp(&b.city));

        QualityReportExport {
            schema_version: 1,
            generated_at_ms: now_ms,
            ghost_lines,
            schedule_shifts,
            manifest_freshness,
            degraded_sources,
            pi_resources: read_pi_resources(db_path, uptime_secs),
        }
    }

    /// Zwraca krytyczne alerty (manifest starszy niz 48 h lub RSS powyzej 3200 MB) pod webhook.
    pub fn alert_messages(&self, now_ms: i64) -> Vec<(String, String)> {
        let _ = now_ms;
        let mut alerts = Vec::new();
        let mut manifest_entries: Vec<ManifestFreshnessEntry> =
            self.manifests.iter().map(|e| e.value().clone()).collect();
        manifest_entries.sort_by(|a, b| a.city.cmp(&b.city));

        for entry in manifest_entries {
            if let Some(age) = entry.age_hours {
                if age > MANIFEST_ALERT_HOURS {
                    alerts.push((
                        format!("manifest_stale:{}", entry.city),
                        format!(
                            "Nieaktualny manifest.json dla miasta {} (wiek: {:.1} h).",
                            entry.city, age
                        ),
                    ));
                }
            }
        }

        let rss_mb = read_rss_mb();
        if rss_mb > RSS_ALERT_MB {
            alerts.push((
                "pi_high_rss".to_string(),
                format!(
                    "Wysokie zuzycie pamieci RAM przez kilometr-api: {} MB (prog: {} MB).",
                    rss_mb, RSS_ALERT_MB
                ),
            ));
        }

        alerts
    }
}

/// Parsuje tresc `manifest.json` i ocenia jego wiek wzgledem `now_ms`.
pub fn parse_manifest_freshness(city: &str, body: &str, now_ms: i64) -> ManifestFreshnessEntry {
    let val: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(err) => return error_manifest_entry(city, now_ms, format!("Blad JSON: {err}")),
    };

    let Some(built_ms) = extract_manifest_timestamp_ms(&val) else {
        return error_manifest_entry(
            city,
            now_ms,
            "Brak pola czasu buildu (generatedAt/generated_at/builtAt/timestamp)".to_string(),
        );
    };

    let raw_age_hours = (now_ms.saturating_sub(built_ms) as f64) / 3_600_000.0;
    let age_hours = (raw_age_hours.max(0.0) * 100.0).round() / 100.0;
    let threshold = if is_major_city(city) {
        MANIFEST_STALE_MAJOR_HOURS
    } else {
        MANIFEST_STALE_MINOR_HOURS
    };
    let status = if age_hours <= threshold {
        "ok"
    } else {
        "stale"
    };

    ManifestFreshnessEntry {
        city: city.to_string(),
        status: status.to_string(),
        age_hours: Some(age_hours),
        last_checked_ms: now_ms,
        error: None,
    }
}

/// Odczytuje zuzycie RAM procesu oraz wolne/calkowite miejsce na dysku dla `db_path`.
pub fn read_pi_resources(db_path: &Path, uptime_secs: u64) -> PiResourceSummary {
    let rss_mb = read_rss_mb();
    let (disk_free_gb, disk_total_gb) = read_disk_usage_gb(db_path);
    PiResourceSummary {
        rss_mb,
        disk_free_gb,
        disk_total_gb,
        uptime_secs,
    }
}

fn read_rss_mb() -> u64 {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return 0;
    };
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let kb = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            return kb / 1024;
        }
    }
    0
}

fn read_disk_usage_gb(db_path: &Path) -> (f64, f64) {
    let target = if db_path.exists() {
        db_path
    } else if let Some(parent) = db_path.parent().filter(|p| !p.as_os_str().is_empty() && p.exists())
    {
        parent
    } else {
        Path::new(".")
    };

    let Ok(output) = Command::new("df").args(["-Pk"]).arg(target).output() else {
        return (0.0, 0.0);
    };
    if !output.status.success() {
        return (0.0, 0.0);
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let Some(line) = text.lines().nth(1) else {
        return (0.0, 0.0);
    };
    let cols: Vec<&str> = line.split_whitespace().collect();
    if cols.len() < 4 {
        return (0.0, 0.0);
    }
    let total_kb = cols[1].parse::<f64>().unwrap_or(0.0);
    let avail_kb = cols[3].parse::<f64>().unwrap_or(0.0);
    let div = 1024.0 * 1024.0;
    let total_gb = ((total_kb / div) * 100.0).round() / 100.0;
    let free_gb = ((avail_kb / div) * 100.0).round() / 100.0;
    (free_gb, total_gb)
}

fn error_manifest_entry(city: &str, now_ms: i64, error: String) -> ManifestFreshnessEntry {
    ManifestFreshnessEntry {
        city: city.to_string(),
        status: "error".to_string(),
        age_hours: None,
        last_checked_ms: now_ms,
        error: Some(error),
    }
}

fn extract_manifest_timestamp_ms(val: &Value) -> Option<i64> {
    const KEYS: &[&str] = &["generatedAt", "generated_at", "builtAt", "built_at", "timestamp"];
    for key in KEYS {
        let Some(field) = val.get(*key) else {
            continue;
        };
        if let Some(s) = field.as_str() {
            if let Ok(ts) = s.trim().parse::<jiff::Timestamp>() {
                return Some(ts.as_millisecond());
            }
            if let Ok(num) = s.trim().parse::<i64>() {
                return Some(normalize_epoch_ms(num));
            }
        } else if let Some(n) = field.as_i64() {
            return Some(normalize_epoch_ms(n));
        } else if let Some(n) = field.as_u64() {
            return Some(normalize_epoch_ms(n as i64));
        } else if let Some(n) = field.as_f64() {
            if n.is_finite() && n > 0.0 {
                return Some(normalize_epoch_ms(n.round() as i64));
            }
        }
    }
    None
}

fn normalize_epoch_ms(raw: i64) -> i64 {
    if raw > 0 && raw < 1_000_000_000_000 {
        raw.saturating_mul(1000)
    } else {
        raw
    }
}

fn is_major_city(city: &str) -> bool {
    let norm = city.trim().to_ascii_lowercase();
    MAJOR_CITIES.contains(&norm.as_str())
}

fn normalize_line(line: &str) -> String {
    line.trim().to_ascii_uppercase()
}

fn compute_median(values: &mut [i32]) -> i32 {
    values.sort_unstable();
    let len = values.len();
    if len == 0 {
        return 0;
    }
    let mid = len / 2;
    if len % 2 == 1 {
        values[mid]
    } else {
        ((values[mid - 1] as i64 + values[mid] as i64) / 2) as i32
    }
}

fn warsaw_second_of_day(now_ms: i64) -> i32 {
    let ts = jiff::Timestamp::from_millisecond(now_ms).unwrap_or_else(|_| jiff::Timestamp::now());
    let dt = ts
        .in_tz("Europe/Warsaw")
        .unwrap_or_else(|_| ts.to_zoned_datetime(jiff::tz::TimeZone::UTC));
    dt.hour() as i32 * 3600 + dt.minute() as i32 * 60 + dt.second() as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_vehicle(city: &str, id: &str, line: &str, mode: &str, delay_sec: Option<i32>, ts: i64) -> VehicleSnapshot {
        VehicleSnapshot {
            city: city.to_string(),
            vehicle_id: id.to_string(),
            line: line.to_string(),
            mode: mode.to_string(),
            lat: 51.11,
            lon: 17.03,
            bearing: None,
            delay_sec,
            timestamp_ms: ts,
            headsign: None,
            brigade: None,
            model: None,
            agency: None,
            current_stop: None,
            next_stop: None,
            upcoming_stops: Vec::new(),
            source: "test".to_string(),
            is_rail: false,
        }
    }

    #[test]
    fn detects_ghost_line_and_protects_low_volume_feed() {
        let engine = QualityCanaryEngine::new();
        // 2026-05-12T10:00:00Z -> 12:00:00 Europe/Warsaw (43200 s).
        let t0: i64 = "2026-05-12T10:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        let mut gtfs = HashMap::new();
        gtfs.insert("4".to_string(), ("tram".to_string(), 6 * 3600, 22 * 3600));
        gtfs.insert("145".to_string(), ("bus".to_string(), 6 * 3600, 22 * 3600));

        // 20 pojazdow linii 145, zero linii 4.
        let vehicles_20: Vec<VehicleSnapshot> = (0..20)
            .map(|i| make_vehicle("wroclaw", &format!("v{i}"), "145", "bus", Some(30), t0))
            .collect();

        engine.observe_city_quality("wroclaw", &gtfs, &vehicles_20, t0);
        let t35 = t0 + 35 * 60 * 1000;
        engine.observe_city_quality("wroclaw", &gtfs, &vehicles_20, t35);

        let report = engine.export_report(Vec::new(), Path::new("."), 10, t35);
        assert_eq!(report.ghost_lines.len(), 1);
        assert_eq!(report.ghost_lines[0].line, "4");
        assert_eq!(report.ghost_lines[0].mode, "tram");
        assert_eq!(report.ghost_lines[0].active_city_vehicles, 20);
        assert_eq!(report.ghost_lines[0].minutes_missing, 35);

        // Gdy pojawia sie 1 pojazd linii 4, wpis znika.
        let mut with_line_4 = vehicles_20.clone();
        with_line_4.push(make_vehicle("wroclaw", "t1", "4", "tram", Some(0), t35 + 60_000));
        engine.observe_city_quality("wroclaw", &gtfs, &with_line_4, t35 + 60_000);
        let after_recover = engine.export_report(Vec::new(), Path::new("."), 10, t35 + 60_000);
        assert!(after_recover.ghost_lines.is_empty());

        // Przy 5 pojazdach w miescie (ponizej progu 15) nie zglaszamy linii widm.
        let engine_small = QualityCanaryEngine::new();
        let vehicles_5: Vec<VehicleSnapshot> = (0..5)
            .map(|i| make_vehicle("wroclaw", &format!("s{i}"), "145", "bus", Some(0), t0))
            .collect();
        engine_small.observe_city_quality("wroclaw", &gtfs, &vehicles_5, t0);
        engine_small.observe_city_quality("wroclaw", &gtfs, &vehicles_5, t35);
        let small_report = engine_small.export_report(Vec::new(), Path::new("."), 10, t35);
        assert!(small_report.ghost_lines.is_empty());
    }

    #[test]
    fn detects_schedule_shift_and_clears_after_recovery() {
        let engine = QualityCanaryEngine::new();
        let t0: i64 = "2026-05-12T10:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        let gtfs = HashMap::new();

        let late_vehicles = vec![
            make_vehicle("krakow", "k1", "50", "tram", Some(280), t0),
            make_vehicle("krakow", "k2", "50", "tram", Some(300), t0),
            make_vehicle("krakow", "k3", "50", "tram", Some(320), t0),
        ];

        engine.observe_city_quality("krakow", &gtfs, &late_vehicles, t0);
        let t15 = t0 + 15 * 60 * 1000;
        engine.observe_city_quality("krakow", &gtfs, &late_vehicles, t15);
        let t30 = t0 + 30 * 60 * 1000;
        engine.observe_city_quality("krakow", &gtfs, &late_vehicles, t30);
        let t35 = t0 + 35 * 60 * 1000;
        engine.observe_city_quality("krakow", &gtfs, &late_vehicles, t35);

        let report = engine.export_report(Vec::new(), Path::new("."), 10, t35);
        assert_eq!(report.schedule_shifts.len(), 1);
        assert_eq!(report.schedule_shifts[0].line, "50");
        assert_eq!(report.schedule_shifts[0].median_delay_sec, 300);
        assert_eq!(report.schedule_shifts[0].sample_vehicles, 3);
        assert_eq!(report.schedule_shifts[0].minutes_persistent, 35);

        // Po spadku mediany do +60 s (zakres -120..180) wpis znika.
        let recovered = vec![
            make_vehicle("krakow", "k1", "50", "tram", Some(40), t35 + 60_000),
            make_vehicle("krakow", "k2", "50", "tram", Some(60), t35 + 60_000),
            make_vehicle("krakow", "k3", "50", "tram", Some(80), t35 + 60_000),
        ];
        engine.observe_city_quality("krakow", &gtfs, &recovered, t35 + 60_000);
        let after = engine.export_report(Vec::new(), Path::new("."), 10, t35 + 60_000);
        assert!(after.schedule_shifts.is_empty());
    }

    #[test]
    fn parses_manifest_freshness_statuses() {
        let now_ms: i64 = "2026-05-12T12:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        let ok_json = r#"{"generatedAt":"2026-05-12T00:00:00Z"}"#;
        let ok = parse_manifest_freshness("wroclaw", ok_json, now_ms);
        assert_eq!(ok.status, "ok");
        assert_eq!(ok.age_hours, Some(12.0));
        assert!(ok.error.is_none());

        let stale_ts = now_ms - 40 * 3_600_000;
        let stale_json = format!(r#"{{"builtAt":{stale_ts}}}"#);
        let stale_major = parse_manifest_freshness("wroclaw", &stale_json, now_ms);
        assert_eq!(stale_major.status, "stale");
        assert_eq!(stale_major.age_hours, Some(40.0));

        // Mniejsze miasto ma prog 48 h, wiec 40 h to nadal ok.
        let ok_minor = parse_manifest_freshness("suwalki", &stale_json, now_ms);
        assert_eq!(ok_minor.status, "ok");

        let err = parse_manifest_freshness("wroclaw", "{not-json", now_ms);
        assert_eq!(err.status, "error");
        assert!(err.age_hours.is_none());
        assert!(err.error.is_some());
    }
}
