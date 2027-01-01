use dashmap::DashMap;
use flate2::read::GzDecoder;
use reqwest::{Client, StatusCode};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use tracing::{debug, info};

use crate::models::{
    DetourHoursExport, DetourStopExport, DetourStopRefExport, VehicleSnapshot,
    VerifiedDetourExport,
};

/// Minimalna liczba niezaleznych przejazdow GPS potwierdzajacych objazd.
pub const MIN_DETOUR_CONFIRMATIONS: u32 = 3;
/// Minimalny odstep (ms), po ktorym ten sam pojazd moze dodac kolejne potwierdzenie (nowy obieg).
const SAME_VEHICLE_COOLDOWN_MS: i64 = 30 * 60 * 1000;
/// Czas waznosci zebranych potwierdzen przejazdow (ms).
const PASS_TTL_MS: i64 = 6 * 3600 * 1000;
/// Liczba przejazdow po starej trasie zdejmujaca weryfikacje objazdu.
const NORMAL_PASSES_TO_REVOKE: u32 = 3;
/// Promien zaliczenia przystanku na trasie objazdowej (metry).
const DETOUR_STOP_RADIUS_M: f64 = 165.0;
/// Promien wykrycia przejazdu przez pominiety przystanek (metry).
const OMITTED_STOP_RADIUS_M: f64 = 120.0;
/// Minimalny odstep czasowy miedzy kolejnymi probkami tego samego pojazdu w sledzeniu.
const MAX_TRACK_IDLE_MS: i64 = 25 * 60 * 1000;
/// Odswiezanie grafu GTFS miasta nie czesciej niz co 6 godzin.
const GTFS_GRAPH_REFRESH_MS: i64 = 6 * 3600 * 1000;

/// Minimalna reprezentacja pliku `{city}/disruptions.json` z R2.
#[derive(Debug, Clone, Deserialize)]
pub struct DisruptionsFeed {
    #[serde(default)]
    pub alerts: Vec<DisruptionAlertRaw>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DisruptionAlertRaw {
    pub id: String,
    #[serde(default)]
    pub headline: String,
    #[serde(default)]
    pub is_resolved: bool,
    #[serde(default)]
    pub is_transit_alert: Option<bool>,
    #[serde(default)]
    pub valid_from: Option<String>,
    #[serde(default)]
    pub valid_to: Option<String>,
    #[serde(default)]
    pub line_changes: Vec<LineChangeRaw>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LineChangeRaw {
    pub line: String,
    #[serde(default)]
    pub direction: Option<String>,
    pub change: String,
    #[serde(default)]
    pub from_stop: Option<String>,
    #[serde(default)]
    pub to_stop: Option<String>,
    #[serde(default)]
    pub via: Option<Vec<String>>,
    #[serde(default)]
    pub omitted_stops: Vec<String>,
    #[serde(default)]
    pub temporary_stops: Vec<String>,
    #[serde(default)]
    pub hours: Vec<DisruptionHoursRaw>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DisruptionHoursRaw {
    pub from: String,
    pub to: String,
}

/// Diagnostyczny podglad kandydata objazdu zwracany przez `GET /v1/detours`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetourCandidateStatus {
    pub id: String,
    pub alert_id: String,
    pub headline: String,
    pub line: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    pub change: String,
    pub verified: bool,
    pub confirmations: u32,
    pub required_confirmations: u32,
    pub normal_passes: u32,
    pub stops_count: usize,
    pub normal_duration_sec: i32,
    pub detour_duration_sec: i32,
    pub delta_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_confirmed_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_from_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_until_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CityDetoursResponse {
    pub city: String,
    pub updated_at_ms: i64,
    pub required_confirmations: u32,
    pub verified_count: usize,
    pub candidates_count: usize,
    pub verified: Vec<VerifiedDetourExport>,
    pub candidates: Vec<DetourCandidateStatus>,
}

#[derive(Debug, Clone)]
pub struct GraphStop {
    pub stop_id: String,
    pub name: String,
    pub norm: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone)]
pub struct LinePattern {
    pub mode: String,
    pub headsign: String,
    pub stops: Vec<usize>,
    pub cum_sec: Vec<i32>,
}

/// Kompaktowy graf przystankow i wzorcow jednego miasta (ok. 300 KB RAM).
#[derive(Debug, Clone, Default)]
pub struct CityGtfsGraph {
    pub stops: Vec<GraphStop>,
    pub by_norm: HashMap<String, Vec<usize>>,
    /// Krawedzie (sasiad, mediana czasu w sekundach) osobno dla tramwajow i autobusow.
    pub edges_tram: Vec<Vec<(usize, i32)>>,
    pub edges_bus: Vec<Vec<(usize, i32)>>,
    /// Klucz: znormalizowany numer linii (UPPERCASE).
    pub line_patterns: HashMap<String, Vec<LinePattern>>,
    pub loaded_at_ms: i64,
    pub etag: String,
}

#[derive(Debug, Clone)]
struct PlannedStop {
    stop_id: String,
    name: String,
    lat: f64,
    lon: f64,
    base_offset_sec: i32,
    estimated_offset_sec: i32,
    is_temporary: bool,
}

#[derive(Debug, Clone)]
struct OmittedStopPoint {
    stop_id: String,
    name: String,
    lat: f64,
    lon: f64,
}

#[derive(Debug, Clone)]
struct ConfirmedPass {
    vehicle_id: String,
    completed_at_ms: i64,
    /// Zmierzony czas [s] od from_stop do indeksu przystanku w `stops` (opcjonalnie).
    observed_offsets: HashMap<usize, i32>,
    total_duration_sec: Option<i32>,
}

#[derive(Debug, Clone)]
struct VehicleProgress {
    started_from_ms: Option<i64>,
    max_detour_idx: usize,
    hit_inner_indices: HashSet<usize>,
    hit_offsets_sec: HashMap<usize, i32>,
    hit_omitted_in_run: bool,
    hit_normal_from_ms: Option<i64>,
    hit_shortened_turn_ms: Option<i64>,
    last_seen_ms: i64,
}

#[derive(Debug, Clone)]
struct DetourCandidate {
    id: String,
    alert_id: String,
    headline: String,
    line: String,
    line_norm: String,
    mode: String,
    direction: Option<String>,
    change: String,
    from_stop: Option<DetourStopRefExport>,
    to_stop: Option<DetourStopRefExport>,
    stops: Vec<PlannedStop>,
    omitted_stops: Vec<OmittedStopPoint>,
    normal_duration_sec: i32,
    detour_duration_sec: i32,
    valid_from_ms: Option<i64>,
    valid_until_ms: Option<i64>,
    hours: Vec<DetourHoursExport>,
    confirmed_passes: Vec<ConfirmedPass>,
    normal_passes: Vec<(String, i64)>,
    verified_at_ms: Option<i64>,
    last_confirmed_ms: Option<i64>,
    /// Dla `cancelled`: kolejne okna (co >= 5 min) z aktywnym GPS miasta i 0 pojazdami tej linii.
    empty_line_checks_ms: Vec<i64>,
    vehicle_progress: HashMap<String, VehicleProgress>,
}

impl DetourCandidate {
    fn is_verified(&self, now_ms: i64) -> bool {
        if !self.is_within_validity_window(now_ms) {
            return false;
        }
        self.confirmations_count() >= MIN_DETOUR_CONFIRMATIONS
            && self.normal_passes.len() < NORMAL_PASSES_TO_REVOKE as usize
    }

    fn confirmations_count(&self) -> u32 {
        if self.change == "cancelled" {
            self.empty_line_checks_ms.len() as u32
        } else {
            self.confirmed_passes.len() as u32
        }
    }

    fn is_within_validity_window(&self, now_ms: i64) -> bool {
        // Zapas 15 min przed valid_from (pojazdy wyjezdzaja na objazd nieco wczesniej).
        if let Some(vf) = self.valid_from_ms {
            if now_ms + 15 * 60 * 1000 < vf {
                return false;
            }
        }
        if let Some(vt) = self.valid_until_ms {
            if now_ms > vt {
                return false;
            }
        }
        true
    }

    fn prune_stale(&mut self, now_ms: i64) {
        self.confirmed_passes
            .retain(|p| now_ms - p.completed_at_ms <= PASS_TTL_MS);
        self.normal_passes
            .retain(|(_, ts)| now_ms - *ts <= PASS_TTL_MS);
        self.empty_line_checks_ms
            .retain(|ts| now_ms - *ts <= PASS_TTL_MS);
        self.vehicle_progress
            .retain(|_, vp| now_ms - vp.last_seen_ms <= MAX_TRACK_IDLE_MS);
        if self.confirmations_count() < MIN_DETOUR_CONFIRMATIONS {
            self.verified_at_ms = None;
        }
    }

    fn recompute_timings(&mut self) {
        if self.stops.len() < 2 {
            return;
        }
        let last_idx = self.stops.len() - 1;

        // Zbieramy zmierzone mediany czasow od from_stop dla kazdego przystanku.
        let mut measured: HashMap<usize, i32> = HashMap::new();
        measured.insert(0, 0);
        for idx in 1..=last_idx {
            let mut samples: Vec<i32> = self
                .confirmed_passes
                .iter()
                .filter_map(|p| p.observed_offsets.get(&idx).copied())
                .filter(|&s| s > 0 && s < 7200)
                .collect();
            if idx == last_idx {
                for p in &self.confirmed_passes {
                    if let Some(tot) = p.total_duration_sec {
                        if tot > 0 && tot < 7200 && !p.observed_offsets.contains_key(&idx) {
                            samples.push(tot);
                        }
                    }
                }
            }
            if !samples.is_empty() {
                samples.sort_unstable();
                measured.insert(idx, samples[samples.len() / 2]);
            }
        }

        // Gdy mamy pelny pomiar konca (to_stop), skalujemy bazowe proporcje dla brakujacych przystankow.
        let base_total = self.stops[last_idx].base_offset_sec.max(60);
        let target_total = measured
            .get(&last_idx)
            .copied()
            .unwrap_or(base_total)
            .clamp(30, 7200);

        let mut prev_sec = 0;
        for idx in 0..=last_idx {
            let est = if idx == 0 {
                0
            } else if let Some(&m) = measured.get(&idx) {
                // Wygladzenie 70% live + 30% graf, z zachowaniem monotonicznosci.
                let scaled_base =
                    ((self.stops[idx].base_offset_sec as f64 / base_total as f64)
                        * target_total as f64)
                        .round() as i32;
                let blended = ((m as f64 * 0.75) + (scaled_base as f64 * 0.25)).round() as i32;
                blended.max(prev_sec + 20)
            } else {
                let scaled =
                    ((self.stops[idx].base_offset_sec as f64 / base_total as f64)
                        * target_total as f64)
                        .round() as i32;
                scaled.max(prev_sec + 20)
            };
            self.stops[idx].estimated_offset_sec = est;
            prev_sec = est;
        }
        self.detour_duration_sec = self.stops[last_idx].estimated_offset_sec;
    }

    fn to_export(&self) -> VerifiedDetourExport {
        let delta_sec = if self.change == "detour" {
            self.detour_duration_sec - self.normal_duration_sec
        } else {
            0
        };
        VerifiedDetourExport {
            id: self.id.clone(),
            alert_id: self.alert_id.clone(),
            headline: self.headline.clone(),
            line: self.line.clone(),
            mode: self.mode.clone(),
            direction: self.direction.clone(),
            change: self.change.clone(),
            from_stop: self.from_stop.clone(),
            to_stop: self.to_stop.clone(),
            stops: self
                .stops
                .iter()
                .map(|s| DetourStopExport {
                    stop_id: s.stop_id.clone(),
                    name: s.name.clone(),
                    lat: round_coord(s.lat),
                    lon: round_coord(s.lon),
                    offset_sec: s.estimated_offset_sec,
                    is_temporary: s.is_temporary,
                })
                .collect(),
            omitted_stops: self
                .omitted_stops
                .iter()
                .map(|s| DetourStopRefExport {
                    stop_id: s.stop_id.clone(),
                    name: s.name.clone(),
                    lat: round_coord(s.lat),
                    lon: round_coord(s.lon),
                })
                .collect(),
            normal_duration_sec: self.normal_duration_sec,
            detour_duration_sec: self.detour_duration_sec,
            delta_sec,
            confirmations: self.confirmations_count(),
            verified_at_ms: self.verified_at_ms.unwrap_or(0),
            last_confirmed_ms: self.last_confirmed_ms.unwrap_or(0),
            valid_from_ms: self.valid_from_ms,
            valid_until_ms: self.valid_until_ms,
            hours: self.hours.clone(),
        }
    }

    fn to_status(&self, now_ms: i64) -> DetourCandidateStatus {
        let delta_sec = if self.change == "detour" {
            self.detour_duration_sec - self.normal_duration_sec
        } else {
            0
        };
        DetourCandidateStatus {
            id: self.id.clone(),
            alert_id: self.alert_id.clone(),
            headline: self.headline.clone(),
            line: self.line.clone(),
            mode: self.mode.clone(),
            direction: self.direction.clone(),
            change: self.change.clone(),
            verified: self.is_verified(now_ms),
            confirmations: self.confirmations_count(),
            required_confirmations: MIN_DETOUR_CONFIRMATIONS,
            normal_passes: self.normal_passes.len() as u32,
            stops_count: self.stops.len(),
            normal_duration_sec: self.normal_duration_sec,
            detour_duration_sec: self.detour_duration_sec,
            delta_sec,
            verified_at_ms: self.verified_at_ms,
            last_confirmed_ms: self.last_confirmed_ms,
            valid_from_ms: self.valid_from_ms,
            valid_until_ms: self.valid_until_ms,
        }
    }
}

struct CityDetourState {
    candidates: Vec<DetourCandidate>,
    disruptions_etag: String,
    last_refresh_ms: i64,
}

impl Default for CityDetourState {
    fn default() -> Self {
        Self {
            candidates: Vec::new(),
            disruptions_etag: String::new(),
            last_refresh_ms: 0,
        }
    }
}

/// Silnik analizy objazdow na Raspberry Pi: mapuje komunikaty na graf GTFS
/// i weryfikuje je pozycjami GPS (bramka >= 3 niezaleznych przejazdow).
pub struct DetourEngine {
    tmp_dir: PathBuf,
    graphs: DashMap<String, CityGtfsGraph>,
    states: DashMap<String, RwLock<CityDetourState>>,
}

impl DetourEngine {
    pub fn new(db_path: &Path) -> Self {
        let base_dir = db_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            tmp_dir: base_dir.join("gtfs-tmp"),
            graphs: DashMap::new(),
            states: DashMap::new(),
        }
    }

    /// Wgrywa graf GTFS bezposrednio (uzywane w testach i po ekstrakcji z SQLite).
    pub fn set_city_graph(&self, city: &str, graph: CityGtfsGraph) {
        self.graphs.insert(city.to_string(), graph);
    }

    /// Aktualizuje kandydatow objazdow dla miasta na podstawie pobranego `disruptions.json`.
    pub fn apply_disruptions_feed(
        &self,
        city: &str,
        feed: &DisruptionsFeed,
        etag: String,
        now_ms: i64,
    ) -> usize {
        let Some(graph_ref) = self.graphs.get(city) else {
            return 0;
        };
        let graph = graph_ref.value();
        let built = build_candidates_from_feed(graph, feed, now_ms);
        drop(graph_ref);

        let entry = self
            .states
            .entry(city.to_string())
            .or_insert_with(|| RwLock::new(CityDetourState::default()));
        let mut guard = entry.write().expect("detour state lock");

        // Zachowujemy juz zebrane potwierdzenia GPS dla tych samych ID kandydatow.
        let mut existing: HashMap<String, DetourCandidate> = guard
            .candidates
            .drain(..)
            .map(|c| (c.id.clone(), c))
            .collect();

        let mut merged = Vec::with_capacity(built.len());
        for mut cand in built {
            if let Some(mut prev) = existing.remove(&cand.id) {
                prev.prune_stale(now_ms);
                // Jesli sekwencja przystankow sie nie zmienila, przenosimy potwierdzenia.
                let same_stops = prev.stops.len() == cand.stops.len()
                    && prev
                        .stops
                        .iter()
                        .zip(cand.stops.iter())
                        .all(|(a, b)| a.stop_id == b.stop_id);
                if same_stops {
                    cand.confirmed_passes = prev.confirmed_passes;
                    cand.normal_passes = prev.normal_passes;
                    cand.verified_at_ms = prev.verified_at_ms;
                    cand.last_confirmed_ms = prev.last_confirmed_ms;
                    cand.empty_line_checks_ms = prev.empty_line_checks_ms;
                    cand.vehicle_progress = prev.vehicle_progress;
                    cand.recompute_timings();
                }
            }
            merged.push(cand);
        }

        let count = merged.len();
        guard.candidates = merged;
        guard.disruptions_etag = etag;
        guard.last_refresh_ms = now_ms;
        count
    }

    /// Przetwarza biezaca migawke pojazdow GPS miasta i aktualizuje potwierdzenia objazdow.
    pub fn observe_vehicles(&self, city: &str, vehicles: &[VehicleSnapshot], now_ms: i64) {
        let Some(state_lock) = self.states.get(city) else {
            return;
        };
        let Ok(mut state) = state_lock.write() else {
            return;
        };
        if state.candidates.is_empty() {
            return;
        }

        // Indeks pojazdow wg znormalizowanego numeru linii oraz liczniki per mode (dla `cancelled`).
        let mut by_line: HashMap<String, Vec<&VehicleSnapshot>> = HashMap::new();
        let mut active_by_mode: HashMap<&str, usize> = HashMap::new();
        for v in vehicles {
            if !v.lat.is_finite() || !v.lon.is_finite() {
                continue;
            }
            let key = normalize_line(&v.line);
            if !key.is_empty() {
                by_line.entry(key).or_default().push(v);
            }
            *active_by_mode.entry(v.mode.as_str()).or_insert(0) += 1;
        }

        for cand in &mut state.candidates {
            cand.prune_stale(now_ms);
            if !cand.is_within_validity_window(now_ms) {
                continue;
            }

            let line_vehicles = by_line.get(&cand.line_norm);
            let mode_active_count = active_by_mode.get(cand.mode.as_str()).copied().unwrap_or(0);

            if cand.change == "cancelled" {
                observe_cancelled_candidate(cand, line_vehicles, mode_active_count, now_ms);
                continue;
            }

            let Some(list) = line_vehicles else {
                continue;
            };
            for veh in list {
                match cand.change.as_str() {
                    "detour" => observe_detour_vehicle(cand, veh, now_ms),
                    "shortened" => observe_shortened_vehicle(cand, veh, now_ms),
                    "stops_skipped" => observe_skipped_vehicle(cand, veh, now_ms),
                    _ => {}
                }
            }
        }
    }

    /// Zwraca wylacznie zweryfikowane objazdy (>= 3 przejazdy) do publikacji w R2.
    pub fn export_verified(&self, city: &str, now_ms: i64) -> Vec<VerifiedDetourExport> {
        let Some(state_lock) = self.states.get(city) else {
            return Vec::new();
        };
        let Ok(state) = state_lock.read() else {
            return Vec::new();
        };
        state
            .candidates
            .iter()
            .filter(|c| c.is_verified(now_ms))
            .map(|c| c.to_export())
            .collect()
    }

    /// Zwraca pelny raport diagnostyczny dla `GET /v1/detours?city=...`.
    pub fn status_for_city(&self, city: &str, now_ms: i64) -> CityDetoursResponse {
        let Some(state_lock) = self.states.get(city) else {
            return CityDetoursResponse {
                city: city.to_string(),
                updated_at_ms: now_ms,
                required_confirmations: MIN_DETOUR_CONFIRMATIONS,
                verified_count: 0,
                candidates_count: 0,
                verified: Vec::new(),
                candidates: Vec::new(),
            };
        };
        let Ok(state) = state_lock.read() else {
            return CityDetoursResponse {
                city: city.to_string(),
                updated_at_ms: now_ms,
                required_confirmations: MIN_DETOUR_CONFIRMATIONS,
                verified_count: 0,
                candidates_count: 0,
                verified: Vec::new(),
                candidates: Vec::new(),
            };
        };

        let verified: Vec<VerifiedDetourExport> = state
            .candidates
            .iter()
            .filter(|c| c.is_verified(now_ms))
            .map(|c| c.to_export())
            .collect();
        let candidates: Vec<DetourCandidateStatus> = state
            .candidates
            .iter()
            .map(|c| c.to_status(now_ms))
            .collect();
        CityDetoursResponse {
            city: city.to_string(),
            updated_at_ms: state.last_refresh_ms.max(now_ms),
            required_confirmations: MIN_DETOUR_CONFIRMATIONS,
            verified_count: verified.len(),
            candidates_count: candidates.len(),
            verified,
            candidates,
        }
    }

    /// Pobiera `disruptions.json` miasta i leniwie odswieza graf GTFS gdy sa aktywni kandydaci.
    pub async fn refresh_city_from_r2(
        &self,
        client: &Client,
        data_base_url: &str,
        city: &str,
        now_ms: i64,
    ) -> Result<usize, String> {
        let url = format!("{}/{}/disruptions.json", data_base_url.trim_end_matches('/'), city);
        let last_etag = self
            .states
            .get(city)
            .and_then(|lock| lock.read().ok().map(|s| s.disruptions_etag.clone()))
            .unwrap_or_default();

        let mut req = client.get(&url);
        if !last_etag.is_empty() {
            req = req.header("If-None-Match", &last_etag);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("disruptions {city}: {e}"))?;

        if resp.status() == StatusCode::NOT_MODIFIED {
            let existing_count = self
                .states
                .get(city)
                .and_then(|lock| lock.read().ok().map(|s| s.candidates.len()))
                .unwrap_or(0);
            return Ok(existing_count);
        }
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(0);
        }
        if !resp.status().is_success() {
            return Err(format!("disruptions {city}: HTTP {}", resp.status()));
        }

        let new_etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        let feed: DisruptionsFeed = resp
            .json()
            .await
            .map_err(|e| format!("disruptions {city} JSON: {e}"))?;

        let has_actionable = feed.alerts.iter().any(|a| {
            !a.is_resolved
                && a.is_transit_alert.unwrap_or(true)
                && a.line_changes.iter().any(|lc| {
                    matches!(
                        lc.change.as_str(),
                        "detour" | "shortened" | "stops_skipped" | "cancelled"
                    )
                })
        });

        if !has_actionable {
            // Brak kandydatow: czyscimy stan bez sciagania bazy GTFS.
            let entry = self
                .states
                .entry(city.to_string())
                .or_insert_with(|| RwLock::new(CityDetourState::default()));
            if let Ok(mut guard) = entry.write() {
                guard.candidates.clear();
                guard.disruptions_etag = new_etag;
                guard.last_refresh_ms = now_ms;
            }
            return Ok(0);
        }

        // Leniwe dociagniecie lekkiego grafu GTFS miasta (raz na 6h lub przy zmianie ETag).
        self.ensure_city_graph(client, data_base_url, city, now_ms)
            .await?;

        let count = self.apply_disruptions_feed(city, &feed, new_etag, now_ms);
        debug!(city, candidates = count, "Zaktualizowano kandydatow objazdow");
        Ok(count)
    }

    async fn ensure_city_graph(
        &self,
        client: &Client,
        data_base_url: &str,
        city: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let existing_meta = self
            .graphs
            .get(city)
            .map(|g| (g.loaded_at_ms, g.etag.clone()));
        if let Some((loaded_at, _)) = existing_meta {
            if now_ms - loaded_at < GTFS_GRAPH_REFRESH_MS {
                return Ok(());
            }
        }
        let prev_etag = existing_meta.map(|(_, e)| e).unwrap_or_default();
        let url = format!(
            "{}/{}/db/kilometr-gtfs.db.gz",
            data_base_url.trim_end_matches('/'),
            city
        );
        let mut req = client.get(&url);
        if !prev_etag.is_empty() {
            req = req.header("If-None-Match", &prev_etag);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("gtfs {city} download: {e}"))?;

        if resp.status() == StatusCode::NOT_MODIFIED {
            if let Some(mut g) = self.graphs.get_mut(city) {
                g.loaded_at_ms = now_ms;
            }
            return Ok(());
        }
        if !resp.status().is_success() {
            return Err(format!("gtfs {city}: HTTP {}", resp.status()));
        }

        let new_etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let gz_bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("gtfs {city} body: {e}"))?;

        let tmp_dir = self.tmp_dir.clone();
        let city_owned = city.to_string();
        let graph = tokio::task::spawn_blocking(move || {
            extract_city_graph_from_gz(&gz_bytes, &tmp_dir, &city_owned, now_ms, new_etag)
        })
        .await
        .map_err(|e| format!("gtfs {city} join: {e}"))??;

        info!(
            city,
            stops = graph.stops.len(),
            lines = graph.line_patterns.len(),
            "Zaladowano kompaktowy graf GTFS do weryfikacji objazdow"
        );
        self.graphs.insert(city.to_string(), graph);
        Ok(())
    }
}

/// Dekompresuje `kilometr-gtfs.db.gz` do pliku tymczasowego, buduje kompaktowy graf i usuwa plik.
fn extract_city_graph_from_gz(
    gz_bytes: &[u8],
    tmp_dir: &Path,
    city: &str,
    now_ms: i64,
    etag: String,
) -> Result<CityGtfsGraph, String> {
    std::fs::create_dir_all(tmp_dir)
        .map_err(|e| format!("mkdir {}: {e}", tmp_dir.display()))?;
    let tmp_path = tmp_dir.join(format!("{city}.tmp.db"));

    let mut decoder = GzDecoder::new(gz_bytes);
    {
        let mut out = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("create {}: {e}", tmp_path.display()))?;
        std::io::copy(&mut decoder, &mut out)
            .map_err(|e| format!("gunzip {city}: {e}"))?;
        out.flush().map_err(|e| format!("flush {city}: {e}"))?;
    }

    let result = load_city_graph_from_sqlite(&tmp_path, now_ms, etag);
    let _ = std::fs::remove_file(&tmp_path);
    result
}

/// Wyciaga z bazy SQLite wylacznie przystanki, reprezentatywne wzorce linii i krawedzie miedzyprzystankowe.
pub fn load_city_graph_from_sqlite(
    db_path: &Path,
    now_ms: i64,
    etag: String,
) -> Result<CityGtfsGraph, String> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("open sqlite: {e}"))?;

    let mut stops = Vec::new();
    let mut id_to_idx: HashMap<String, usize> = HashMap::new();
    let mut by_norm: HashMap<String, Vec<usize>> = HashMap::new();

    {
        let mut stmt = conn
            .prepare("SELECT stop_id, name, lat, lon FROM stops")
            .map_err(|e| format!("stops query: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, f64>(2)?,
                    row.get::<_, f64>(3)?,
                ))
            })
            .map_err(|e| format!("stops map: {e}"))?;
        for row in rows.flatten() {
            let (stop_id, name, lat, lon) = row;
            let norm = normalize_stop_name(&name);
            let idx = stops.len();
            id_to_idx.insert(stop_id.clone(), idx);
            if !norm.is_empty() {
                by_norm.entry(norm.clone()).or_default().push(idx);
            }
            stops.push(GraphStop {
                stop_id,
                name,
                norm,
                lat,
                lon,
            });
        }
    }

    // Wybieramy maksymalnie 2 najdluzsze kursy per (route_short, direction, headsign),
    // zeby uniknac skanowania wszystkich milionow wierszy stop_times.
    let mut rep_trips: Vec<(String, String, String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT t.trip_id, r.short, r.type, t.headsign
                 FROM trips t
                 JOIN routes r ON r.route_id = t.route_id
                 GROUP BY r.short, t.direction, t.headsign",
            )
            .map_err(|e| format!("rep trips query: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i32>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| format!("rep trips map: {e}"))?;
        for row in rows.flatten() {
            let (trip_id, short, route_type, headsign) = row;
            let mode = route_type_to_mode(route_type);
            if mode == "train" || mode == "subway" {
                continue;
            }
            rep_trips.push((trip_id, normalize_line(&short), mode.to_string(), headsign));
        }
    }

    let mut edge_samples_tram: HashMap<(usize, usize), Vec<i32>> = HashMap::new();
    let mut edge_samples_bus: HashMap<(usize, usize), Vec<i32>> = HashMap::new();
    let mut line_patterns: HashMap<String, Vec<LinePattern>> = HashMap::new();

    {
        let mut st_stmt = conn
            .prepare(
                "SELECT stop_id, arr_sec, dep_sec FROM stop_times WHERE trip_id = ?1 ORDER BY seq ASC",
            )
            .map_err(|e| format!("stop_times query: {e}"))?;

        for (trip_id, line_norm, mode, headsign) in rep_trips {
            if line_norm.is_empty() {
                continue;
            }
            let Ok(rows) = st_stmt.query_map([&trip_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, i32>(2)?,
                ))
            }) else {
                continue;
            };

            let mut pat_stops = Vec::new();
            let mut pat_sec = Vec::new();
            let mut first_sec: Option<i32> = None;

            for r in rows.flatten() {
                let (sid, arr_sec, dep_sec) = r;
                let Some(&sidx) = id_to_idx.get(&sid) else {
                    continue;
                };
                let t = arr_sec.max(dep_sec);
                let base = *first_sec.get_or_insert(t);
                pat_stops.push(sidx);
                pat_sec.push((t - base).max(0));
            }
            if pat_stops.len() < 2 {
                continue;
            }

            let target_edges = if mode == "tram" {
                &mut edge_samples_tram
            } else {
                &mut edge_samples_bus
            };

            for w in 0..pat_stops.len() - 1 {
                let u = pat_stops[w];
                let v = pat_stops[w + 1];
                if u == v {
                    continue;
                }
                let dt = (pat_sec[w + 1] - pat_sec[w]).clamp(20, 900);
                let vec = target_edges.entry((u, v)).or_default();
                if vec.len() < 15 {
                    vec.push(dt);
                }
            }

            let list = line_patterns.entry(line_norm).or_default();
            // Trzymamy maksymalnie 6 najdluzszych wariantow per linia (wystarczy na oba kierunki i warianty).
            let duplicate = list
                .iter()
                .any(|p| p.stops.len() == pat_stops.len() && p.stops.first() == pat_stops.first() && p.stops.last() == pat_stops.last());
            if !duplicate {
                list.push(LinePattern {
                    mode,
                    headsign,
                    stops: pat_stops,
                    cum_sec: pat_sec,
                });
                if list.len() > 6 {
                    list.sort_by(|a, b| b.stops.len().cmp(&a.stops.len()));
                    list.truncate(6);
                }
            }
        }
    }

    let n = stops.len();
    let mut edges_tram = build_adjacency(n, edge_samples_tram);
    let mut edges_bus = build_adjacency(n, edge_samples_bus);

    // Krawedzie zerokosztowe miedzy slupkami o tej samej nazwie (w promieniu 140 m),
    // zeby objazd mogl zjechac na sasiedni slupek na skrzyzowaniu.
    for group in by_norm.values() {
        if group.len() < 2 || group.len() > 16 {
            continue;
        }
        for i in 0..group.len() {
            for j in (i + 1)..group.len() {
                let a = group[i];
                let b = group[j];
                let dist = haversine_m(stops[a].lat, stops[a].lon, stops[b].lat, stops[b].lon);
                if dist <= 140.0 {
                    edges_tram[a].push((b, 5));
                    edges_tram[b].push((a, 5));
                    edges_bus[a].push((b, 5));
                    edges_bus[b].push((a, 5));
                }
            }
        }
    }

    Ok(CityGtfsGraph {
        stops,
        by_norm,
        edges_tram,
        edges_bus,
        line_patterns,
        loaded_at_ms: now_ms,
        etag,
    })
}

fn build_adjacency(
    n: usize,
    samples: HashMap<(usize, usize), Vec<i32>>,
) -> Vec<Vec<(usize, i32)>> {
    let mut adj = vec![Vec::new(); n];
    for ((u, v), mut dts) in samples {
        dts.sort_unstable();
        let med = dts[dts.len() / 2];
        adj[u].push((v, med));
    }
    adj
}

fn build_candidates_from_feed(
    graph: &CityGtfsGraph,
    feed: &DisruptionsFeed,
    now_ms: i64,
) -> Vec<DetourCandidate> {
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();

    for alert in &feed.alerts {
        if alert.is_resolved || alert.is_transit_alert == Some(false) {
            continue;
        }
        let valid_from_ms = alert.valid_from.as_deref().and_then(parse_iso_ms);
        let valid_until_ms = alert.valid_to.as_deref().and_then(parse_iso_ms);
        if let Some(vt) = valid_until_ms {
            if now_ms > vt {
                continue;
            }
        }

        for (lc_idx, lc) in alert.line_changes.iter().enumerate() {
            let change = lc.change.as_str();
            if !matches!(change, "detour" | "shortened" | "stops_skipped" | "cancelled") {
                continue;
            }
            let line_norm = normalize_line(&lc.line);
            if line_norm.is_empty() {
                continue;
            }
            let Some(patterns) = graph.line_patterns.get(&line_norm) else {
                continue;
            };
            if patterns.is_empty() {
                continue;
            }

            let matching_patterns = select_patterns_for_direction(graph, patterns, lc);
            let hours: Vec<DetourHoursExport> = lc
                .hours
                .iter()
                .map(|h| DetourHoursExport {
                    from: h.from.clone(),
                    to: h.to.clone(),
                })
                .collect();

            for (dir_idx, pat) in matching_patterns.into_iter().enumerate() {
                let cand_id = format!("detour:{}:{}:{}:{}", alert.id, line_norm, lc_idx, dir_idx);
                if !seen_ids.insert(cand_id.clone()) {
                    continue;
                }

                let built = match change {
                    "detour" => build_detour_candidate(
                        graph,
                        alert,
                        lc,
                        pat,
                        cand_id,
                        line_norm.clone(),
                        valid_from_ms,
                        valid_until_ms,
                        hours.clone(),
                    ),
                    "shortened" => build_shortened_candidate(
                        graph,
                        alert,
                        lc,
                        pat,
                        cand_id,
                        line_norm.clone(),
                        valid_from_ms,
                        valid_until_ms,
                        hours.clone(),
                    ),
                    "stops_skipped" => build_skipped_candidate(
                        graph,
                        alert,
                        lc,
                        pat,
                        cand_id,
                        line_norm.clone(),
                        valid_from_ms,
                        valid_until_ms,
                        hours.clone(),
                    ),
                    "cancelled" => Some(DetourCandidate {
                        id: cand_id,
                        alert_id: alert.id.clone(),
                        headline: alert.headline.clone(),
                        line: lc.line.clone(),
                        line_norm: line_norm.clone(),
                        mode: pat.mode.clone(),
                        direction: normalized_direction(lc.direction.as_deref(), &pat.headsign),
                        change: "cancelled".to_string(),
                        from_stop: None,
                        to_stop: None,
                        stops: Vec::new(),
                        omitted_stops: Vec::new(),
                        normal_duration_sec: 0,
                        detour_duration_sec: 0,
                        valid_from_ms,
                        valid_until_ms,
                        hours: hours.clone(),
                        confirmed_passes: Vec::new(),
                        normal_passes: Vec::new(),
                        verified_at_ms: None,
                        last_confirmed_ms: None,
                        empty_line_checks_ms: Vec::new(),
                        vehicle_progress: HashMap::new(),
                    }),
                    _ => None,
                };

                if let Some(cand) = built {
                    out.push(cand);
                }
            }
        }
    }

    out
}

fn select_patterns_for_direction<'a>(
    graph: &CityGtfsGraph,
    patterns: &'a [LinePattern],
    lc: &LineChangeRaw,
) -> Vec<&'a LinePattern> {
    let dir_raw = lc.direction.as_deref().map(str::trim).unwrap_or("");
    let dir_norm = normalize_stop_name(dir_raw);
    let is_both = dir_norm.is_empty()
        || dir_norm == "both"
        || dir_norm.contains("oba")
        || dir_norm.contains("obu kierunk");

    if !is_both {
        let mut matched: Vec<&LinePattern> = patterns
            .iter()
            .filter(|p| {
                let hs = normalize_stop_name(&p.headsign);
                let last_name = p
                    .stops
                    .last()
                    .and_then(|&idx| graph.stops.get(idx))
                    .map(|s| s.norm.as_str())
                    .unwrap_or("");
                hs == dir_norm
                    || hs.contains(&dir_norm)
                    || dir_norm.contains(&hs)
                    || last_name == dir_norm
                    || last_name.contains(&dir_norm)
            })
            .collect();
        if !matched.is_empty() {
            matched.sort_by(|a, b| b.stops.len().cmp(&a.stops.len()));
            matched.truncate(1);
            return matched;
        }
    }

    // Wybieramy maksymalnie po 1 najdluzszym wariancie dla kazdego unikalnego kierunku koncowego.
    let mut best_by_end: HashMap<String, &LinePattern> = HashMap::new();
    for p in patterns {
        let end_key = p
            .stops
            .last()
            .and_then(|&idx| graph.stops.get(idx))
            .map(|s| s.norm.clone())
            .unwrap_or_else(|| normalize_stop_name(&p.headsign));
        let replace = best_by_end
            .get(&end_key)
            .map(|cur| p.stops.len() > cur.stops.len())
            .unwrap_or(true);
        if replace {
            best_by_end.insert(end_key, p);
        }
    }
    let mut out: Vec<&LinePattern> = best_by_end.into_values().collect();
    out.sort_by(|a, b| b.stops.len().cmp(&a.stops.len()));
    out.truncate(2);
    out
}

#[allow(clippy::too_many_arguments)]
fn build_detour_candidate(
    graph: &CityGtfsGraph,
    alert: &DisruptionAlertRaw,
    lc: &LineChangeRaw,
    pat: &LinePattern,
    cand_id: String,
    line_norm: String,
    valid_from_ms: Option<i64>,
    valid_until_ms: Option<i64>,
    hours: Vec<DetourHoursExport>,
) -> Option<DetourCandidate> {
    let via_names: Vec<String> = lc
        .via
        .as_ref()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .chain(lc.temporary_stops.iter().cloned())
        .filter(|s| !s.trim().is_empty())
        .collect();

    if via_names.is_empty() && lc.from_stop.is_none() && lc.to_stop.is_none() {
        return None;
    }

    // Wyznaczamy kotwice (from_pos, to_pos) na bazowej trasie linii.
    let (from_pos, to_pos) = resolve_anchors_on_pattern(
        graph,
        pat,
        lc.from_stop.as_deref(),
        lc.to_stop.as_deref(),
        &via_names,
        &lc.omitted_stops,
    )?;
    if to_pos <= from_pos + 1 {
        return None;
    }

    let from_idx = pat.stops[from_pos];
    let to_idx = pat.stops[to_pos];
    let normal_duration_sec = (pat.cum_sec[to_pos] - pat.cum_sec[from_pos]).max(60);

    // Zbior przystankow z bazowego wycinanego odcinka (do oznaczenia jako pominiete i kary w Dijkstrze).
    let mut old_inner_norms: HashSet<String> = HashSet::new();
    let mut old_inner_indices: Vec<usize> = Vec::new();
    for &sidx in &pat.stops[from_pos + 1..to_pos] {
        old_inner_indices.push(sidx);
        old_inner_norms.insert(graph.stops[sidx].norm.clone());
    }

    // Mapujemy kolejne wpisy `via` na grupy przystankow GTFS (waypointy).
    let mut waypoints: Vec<Vec<usize>> = Vec::new();
    for raw in &via_names {
        let matched = find_stops_matching_name(graph, raw);
        if matched.is_empty() {
            continue;
        }
        // Pomijamy waypointy identyczne z from_stop lub to_stop na brzegach.
        let from_norm = &graph.stops[from_idx].norm;
        let to_norm = &graph.stops[to_idx].norm;
        let filtered: Vec<usize> = matched
            .into_iter()
            .filter(|&idx| graph.stops[idx].norm != *from_norm && graph.stops[idx].norm != *to_norm)
            .collect();
        if !filtered.is_empty() {
            waypoints.push(filtered);
        }
    }

    // Jesli bazowy GTFS juz jedzie przez wszystkie dopasowane waypointy w tej kolejnosci,
    // zmiana jest juz w rozkladzie i nie nakladamy drugiego objazdu.
    if !waypoints.is_empty() && pattern_already_covers_waypoints(graph, pat, from_pos, to_pos, &waypoints) {
        return None;
    }

    let mut forbidden_norms: HashSet<String> = lc
        .omitted_stops
        .iter()
        .map(|s| normalize_stop_name(s))
        .filter(|s| !s.is_empty())
        .collect();
    // Jesli komunikat nie podal jawnych omitted_stops, karzemy srodek starego odcinka,
    // ktory nie jest wprost wymieniony w `via`.
    let via_norms: HashSet<String> = waypoints
        .iter()
        .flatten()
        .map(|&idx| graph.stops[idx].norm.clone())
        .collect();
    for norm in &old_inner_norms {
        if !via_norms.contains(norm) {
            forbidden_norms.insert(norm.clone());
        }
    }

    // Budujemy trase objazdowa na grafie GTFS danego srodka transportu.
    let routed = route_detour_sequence(
        graph,
        &pat.mode,
        from_idx,
        to_idx,
        &waypoints,
        &forbidden_norms,
    )?;

    if routed.len() < 3 {
        return None;
    }

    // Upewniamy sie, ze trasa objazdowa faktycznie rozni sie od starej sekwencji przystankow.
    let detour_norms: HashSet<String> = routed
        .iter()
        .map(|(idx, _)| graph.stops[*idx].norm.clone())
        .collect();
    let omitted_stops: Vec<OmittedStopPoint> = old_inner_indices
        .into_iter()
        .filter(|&idx| !detour_norms.contains(&graph.stops[idx].norm))
        .map(|idx| {
            let s = &graph.stops[idx];
            OmittedStopPoint {
                stop_id: s.stop_id.clone(),
                name: s.name.clone(),
                lat: s.lat,
                lon: s.lon,
            }
        })
        .collect();

    if omitted_stops.is_empty() && routed.len() == (to_pos - from_pos + 1) {
        return None;
    }

    let base_pat_norms: HashSet<&str> = pat
        .stops
        .iter()
        .map(|&idx| graph.stops[idx].norm.as_str())
        .collect();

    let planned_stops: Vec<PlannedStop> = routed
        .iter()
        .enumerate()
        .map(|(i, &(sidx, off_sec))| {
            let s = &graph.stops[sidx];
            let is_anchor = i == 0 || i + 1 == routed.len();
            PlannedStop {
                stop_id: s.stop_id.clone(),
                name: s.name.clone(),
                lat: s.lat,
                lon: s.lon,
                base_offset_sec: off_sec,
                estimated_offset_sec: off_sec,
                is_temporary: !is_anchor && !base_pat_norms.contains(s.norm.as_str()),
            }
        })
        .collect();

    let detour_duration_sec = planned_stops
        .last()
        .map(|s| s.base_offset_sec)
        .unwrap_or(normal_duration_sec);

    let from_s = &graph.stops[from_idx];
    let to_s = &graph.stops[to_idx];

    Some(DetourCandidate {
        id: cand_id,
        alert_id: alert.id.clone(),
        headline: alert.headline.clone(),
        line: lc.line.clone(),
        line_norm,
        mode: pat.mode.clone(),
        direction: normalized_direction(lc.direction.as_deref(), &pat.headsign),
        change: "detour".to_string(),
        from_stop: Some(DetourStopRefExport {
            stop_id: from_s.stop_id.clone(),
            name: from_s.name.clone(),
            lat: round_coord(from_s.lat),
            lon: round_coord(from_s.lon),
        }),
        to_stop: Some(DetourStopRefExport {
            stop_id: to_s.stop_id.clone(),
            name: to_s.name.clone(),
            lat: round_coord(to_s.lat),
            lon: round_coord(to_s.lon),
        }),
        stops: planned_stops,
        omitted_stops,
        normal_duration_sec,
        detour_duration_sec,
        valid_from_ms,
        valid_until_ms,
        hours,
        confirmed_passes: Vec::new(),
        normal_passes: Vec::new(),
        verified_at_ms: None,
        last_confirmed_ms: None,
        empty_line_checks_ms: Vec::new(),
        vehicle_progress: HashMap::new(),
    })
}

#[allow(clippy::too_many_arguments)]
fn build_shortened_candidate(
    graph: &CityGtfsGraph,
    alert: &DisruptionAlertRaw,
    lc: &LineChangeRaw,
    pat: &LinePattern,
    cand_id: String,
    line_norm: String,
    valid_from_ms: Option<i64>,
    valid_until_ms: Option<i64>,
    hours: Vec<DetourHoursExport>,
) -> Option<DetourCandidate> {
    let to_name = lc.to_stop.as_deref()?;
    let to_pos = find_stop_pos_on_pattern(graph, pat, to_name)?;
    if to_pos == 0 || to_pos + 1 >= pat.stops.len() {
        return None;
    }

    let omitted_stops: Vec<OmittedStopPoint> = pat.stops[to_pos + 1..]
        .iter()
        .map(|&idx| {
            let s = &graph.stops[idx];
            OmittedStopPoint {
                stop_id: s.stop_id.clone(),
                name: s.name.clone(),
                lat: s.lat,
                lon: s.lon,
            }
        })
        .collect();
    if omitted_stops.is_empty() {
        return None;
    }

    let from_s = &graph.stops[pat.stops[0]];
    let to_s = &graph.stops[pat.stops[to_pos]];

    Some(DetourCandidate {
        id: cand_id,
        alert_id: alert.id.clone(),
        headline: alert.headline.clone(),
        line: lc.line.clone(),
        line_norm,
        mode: pat.mode.clone(),
        direction: normalized_direction(lc.direction.as_deref(), &pat.headsign),
        change: "shortened".to_string(),
        from_stop: Some(DetourStopRefExport {
            stop_id: from_s.stop_id.clone(),
            name: from_s.name.clone(),
            lat: round_coord(from_s.lat),
            lon: round_coord(from_s.lon),
        }),
        to_stop: Some(DetourStopRefExport {
            stop_id: to_s.stop_id.clone(),
            name: to_s.name.clone(),
            lat: round_coord(to_s.lat),
            lon: round_coord(to_s.lon),
        }),
        stops: Vec::new(),
        omitted_stops,
        normal_duration_sec: 0,
        detour_duration_sec: 0,
        valid_from_ms,
        valid_until_ms,
        hours,
        confirmed_passes: Vec::new(),
        normal_passes: Vec::new(),
        verified_at_ms: None,
        last_confirmed_ms: None,
        empty_line_checks_ms: Vec::new(),
        vehicle_progress: HashMap::new(),
    })
}

#[allow(clippy::too_many_arguments)]
fn build_skipped_candidate(
    graph: &CityGtfsGraph,
    alert: &DisruptionAlertRaw,
    lc: &LineChangeRaw,
    pat: &LinePattern,
    cand_id: String,
    line_norm: String,
    valid_from_ms: Option<i64>,
    valid_until_ms: Option<i64>,
    hours: Vec<DetourHoursExport>,
) -> Option<DetourCandidate> {
    if lc.omitted_stops.is_empty() {
        return None;
    }
    let mut skipped_positions = Vec::new();
    let mut omitted_stops = Vec::new();
    for name in &lc.omitted_stops {
        if let Some(pos) = find_stop_pos_on_pattern(graph, pat, name) {
            if !skipped_positions.contains(&pos) {
                skipped_positions.push(pos);
                let s = &graph.stops[pat.stops[pos]];
                omitted_stops.push(OmittedStopPoint {
                    stop_id: s.stop_id.clone(),
                    name: s.name.clone(),
                    lat: s.lat,
                    lon: s.lon,
                });
            }
        }
    }
    if omitted_stops.is_empty() {
        return None;
    }
    skipped_positions.sort_unstable();
    let first_skip = skipped_positions[0];
    let last_skip = *skipped_positions.last().unwrap();
    let from_pos = first_skip.saturating_sub(1);
    let to_pos = (last_skip + 1).min(pat.stops.len() - 1);
    let from_s = &graph.stops[pat.stops[from_pos]];
    let to_s = &graph.stops[pat.stops[to_pos]];

    Some(DetourCandidate {
        id: cand_id,
        alert_id: alert.id.clone(),
        headline: alert.headline.clone(),
        line: lc.line.clone(),
        line_norm,
        mode: pat.mode.clone(),
        direction: normalized_direction(lc.direction.as_deref(), &pat.headsign),
        change: "stops_skipped".to_string(),
        from_stop: Some(DetourStopRefExport {
            stop_id: from_s.stop_id.clone(),
            name: from_s.name.clone(),
            lat: round_coord(from_s.lat),
            lon: round_coord(from_s.lon),
        }),
        to_stop: Some(DetourStopRefExport {
            stop_id: to_s.stop_id.clone(),
            name: to_s.name.clone(),
            lat: round_coord(to_s.lat),
            lon: round_coord(to_s.lon),
        }),
        stops: Vec::new(),
        omitted_stops,
        normal_duration_sec: 0,
        detour_duration_sec: 0,
        valid_from_ms,
        valid_until_ms,
        hours,
        confirmed_passes: Vec::new(),
        normal_passes: Vec::new(),
        verified_at_ms: None,
        last_confirmed_ms: None,
        empty_line_checks_ms: Vec::new(),
        vehicle_progress: HashMap::new(),
    })
}

fn resolve_anchors_on_pattern(
    graph: &CityGtfsGraph,
    pat: &LinePattern,
    from_stop: Option<&str>,
    to_stop: Option<&str>,
    via_names: &[String],
    omitted_stops: &[String],
) -> Option<(usize, usize)> {
    let mut from_pos = from_stop.and_then(|s| find_stop_pos_on_pattern(graph, pat, s));
    let mut to_pos = to_stop.and_then(|s| find_stop_pos_on_pattern(graph, pat, s));

    // Gdy komunikat nie podaje jawnego from_stop/to_stop, szukamy kotwic z brzegow `via` lub `omitted_stops`.
    if from_pos.is_none() || to_pos.is_none() {
        let mut omitted_positions: Vec<usize> = omitted_stops
            .iter()
            .filter_map(|name| find_stop_pos_on_pattern(graph, pat, name))
            .collect();
        omitted_positions.sort_unstable();
        if !omitted_positions.is_empty() {
            if from_pos.is_none() {
                from_pos = Some(omitted_positions[0].saturating_sub(1));
            }
            if to_pos.is_none() {
                let last = *omitted_positions.last().unwrap();
                to_pos = Some((last + 1).min(pat.stops.len() - 1));
            }
        }
    }

    if from_pos.is_none() && !via_names.is_empty() {
        for name in via_names.iter().take(3) {
            if let Some(pos) = find_stop_pos_on_pattern(graph, pat, name) {
                from_pos = Some(pos);
                break;
            }
            if let Some(pos) = find_nearest_pattern_pos_to_name(graph, pat, name, 450.0) {
                from_pos = Some(pos);
                break;
            }
        }
    }
    if to_pos.is_none() && !via_names.is_empty() {
        for name in via_names.iter().rev().take(3) {
            if let Some(pos) = find_stop_pos_on_pattern(graph, pat, name) {
                to_pos = Some(pos);
                break;
            }
            if let Some(pos) = find_nearest_pattern_pos_to_name(graph, pat, name, 450.0) {
                to_pos = Some(pos);
                break;
            }
        }
    }

    match (from_pos, to_pos) {
        (Some(f), Some(t)) if t > f + 1 => Some((f, t)),
        _ => None,
    }
}

fn find_stop_pos_on_pattern(graph: &CityGtfsGraph, pat: &LinePattern, raw_name: &str) -> Option<usize> {
    let target = normalize_stop_name(raw_name);
    if target.len() < 2 {
        return None;
    }
    // Najpierw dokladne dopasowanie.
    for (pos, &sidx) in pat.stops.iter().enumerate() {
        if graph.stops[sidx].norm == target {
            return Some(pos);
        }
    }
    // Potem dopasowanie zawierajace (np. "Kazimierza Wielkiego" <-> "Pl. Kazimierza Wielkiego").
    for (pos, &sidx) in pat.stops.iter().enumerate() {
        let norm = &graph.stops[sidx].norm;
        if norm.len() >= 4 && (norm.contains(&target) || target.contains(norm)) {
            return Some(pos);
        }
    }
    None
}

fn find_nearest_pattern_pos_to_name(
    graph: &CityGtfsGraph,
    pat: &LinePattern,
    raw_name: &str,
    max_dist_m: f64,
) -> Option<usize> {
    let matched = find_stops_matching_name(graph, raw_name);
    if matched.is_empty() {
        return None;
    }
    let mut best: Option<(usize, f64)> = None;
    for (pos, &pidx) in pat.stops.iter().enumerate() {
        let ps = &graph.stops[pidx];
        for &midx in &matched {
            let ms = &graph.stops[midx];
            let d = haversine_m(ps.lat, ps.lon, ms.lat, ms.lon);
            if d <= max_dist_m && best.map(|(_, bd)| d < bd).unwrap_or(true) {
                best = Some((pos, d));
            }
        }
    }
    best.map(|(pos, _)| pos)
}

fn find_stops_matching_name(graph: &CityGtfsGraph, raw_name: &str) -> Vec<usize> {
    let target = normalize_stop_name(raw_name);
    if target.len() < 3 {
        return Vec::new();
    }
    if let Some(exact) = graph.by_norm.get(&target) {
        return exact.clone();
    }
    let mut out = Vec::new();
    for (norm, idxs) in &graph.by_norm {
        if norm.len() >= 4 && (norm.contains(&target) || target.contains(norm)) {
            out.extend_from_slice(idxs);
            if out.len() >= 12 {
                break;
            }
        }
    }
    out
}

fn pattern_already_covers_waypoints(
    graph: &CityGtfsGraph,
    pat: &LinePattern,
    from_pos: usize,
    to_pos: usize,
    waypoints: &[Vec<usize>],
) -> bool {
    let mut cursor = from_pos;
    for wp in waypoints {
        let wp_norms: HashSet<&str> = wp.iter().map(|&idx| graph.stops[idx].norm.as_str()).collect();
        let mut found = None;
        for pos in cursor..=to_pos {
            if wp_norms.contains(graph.stops[pat.stops[pos]].norm.as_str()) {
                found = Some(pos);
                break;
            }
        }
        match found {
            Some(pos) => cursor = pos,
            None => return false,
        }
    }
    true
}

#[derive(Copy, Clone, Eq, PartialEq)]
struct DijkstraState {
    cost: i32,
    node: usize,
}

impl Ord for DijkstraState {
    fn cmp(&self, other: &Self) -> Ordering {
        other.cost.cmp(&self.cost).then_with(|| self.node.cmp(&other.node))
    }
}

impl PartialOrd for DijkstraState {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Wyznacza sekwencje przystankow i czasow (stop_idx, offset_sec) dla objazdu po grafie GTFS.
fn route_detour_sequence(
    graph: &CityGtfsGraph,
    mode: &str,
    from_idx: usize,
    to_idx: usize,
    waypoints: &[Vec<usize>],
    forbidden_norms: &HashSet<String>,
) -> Option<Vec<(usize, i32)>> {
    let adj = if mode == "tram" {
        &graph.edges_tram
    } else {
        &graph.edges_bus
    };

    let mut chain_targets: Vec<Vec<usize>> = Vec::with_capacity(waypoints.len() + 1);
    for wp in waypoints {
        chain_targets.push(wp.clone());
    }
    chain_targets.push(vec![to_idx]);

    let mut full_nodes: Vec<usize> = vec![from_idx];
    let mut full_offsets: Vec<i32> = vec![0];
    let mut cur_node = from_idx;
    let mut cur_sec = 0;

    for target_set in &chain_targets {
        if let Some((seg_nodes, seg_secs)) =
            dijkstra_segment(graph, adj, cur_node, target_set, forbidden_norms)
        {
            for i in 1..seg_nodes.len() {
                let node = seg_nodes[i];
                let step = (seg_secs[i] - seg_secs[i - 1]).max(5);
                // Scalamy przeskoki miedzy slupkami tego samego przystanku (koszt 5s).
                if let Some(&last_node) = full_nodes.last() {
                    if graph.stops[last_node].norm == graph.stops[node].norm {
                        continue;
                    }
                }
                cur_sec += step;
                full_nodes.push(node);
                full_offsets.push(cur_sec);
            }
            cur_node = *seg_nodes.last().unwrap();
        } else {
            // Fallback geometryczny, gdy ulica objazdu nie ma zadnej linii w grafie GTFS.
            let next_node = pick_closest_node(graph, cur_node, target_set)?;
            let dist_m = haversine_m(
                graph.stops[cur_node].lat,
                graph.stops[cur_node].lon,
                graph.stops[next_node].lat,
                graph.stops[next_node].lon,
            );
            let speed_mps = if mode == "tram" { 5.0 } else { 5.5 };
            let est_sec = ((dist_m / speed_mps).round() as i32 + 25).clamp(30, 1200);
            if graph.stops[cur_node].norm != graph.stops[next_node].norm {
                cur_sec += est_sec;
                full_nodes.push(next_node);
                full_offsets.push(cur_sec);
            }
            cur_node = next_node;
        }
    }

    // Upewniamy sie, ze konczymy na to_idx (lub przystanku o tej samej nazwie).
    if let Some(&last) = full_nodes.last() {
        if graph.stops[last].norm != graph.stops[to_idx].norm {
            return None;
        }
    }

    Some(full_nodes.into_iter().zip(full_offsets).collect())
}

fn pick_closest_node(graph: &CityGtfsGraph, from_idx: usize, candidates: &[usize]) -> Option<usize> {
    let fs = &graph.stops[from_idx];
    candidates
        .iter()
        .copied()
        .min_by(|&a, &b| {
            let da = haversine_m(fs.lat, fs.lon, graph.stops[a].lat, graph.stops[a].lon);
            let db = haversine_m(fs.lat, fs.lon, graph.stops[b].lat, graph.stops[b].lon);
            da.partial_cmp(&db).unwrap_or(Ordering::Equal)
        })
}

fn dijkstra_segment(
    graph: &CityGtfsGraph,
    adj: &[Vec<(usize, i32)>],
    start: usize,
    targets: &[usize],
    forbidden_norms: &HashSet<String>,
) -> Option<(Vec<usize>, Vec<i32>)> {
    let target_set: HashSet<usize> = targets.iter().copied().collect();
    if target_set.contains(&start) {
        return Some((vec![start], vec![0]));
    }
    let target_norms: HashSet<&str> = targets
        .iter()
        .map(|&idx| graph.stops[idx].norm.as_str())
        .collect();

    let mut dist: HashMap<usize, i32> = HashMap::new();
    let mut prev: HashMap<usize, usize> = HashMap::new();
    let mut heap = BinaryHeap::new();
    dist.insert(start, 0);
    heap.push(DijkstraState { cost: 0, node: start });

    let mut reached: Option<usize> = None;
    let max_cost = 2400; // max 40 min na pojedynczy segment objazdu

    while let Some(DijkstraState { cost, node }) = heap.pop() {
        if cost > max_cost {
            break;
        }
        if cost > *dist.get(&node).unwrap_or(&i32::MAX) {
            continue;
        }
        if target_set.contains(&node) {
            reached = Some(node);
            break;
        }
        for &(next, weight) in &adj[node] {
            let next_norm = graph.stops[next].norm.as_str();
            let penalty = if !target_norms.contains(next_norm) && forbidden_norms.contains(next_norm)
            {
                // Silna kara za wejscie na wykluczony przystanek, ale nie twarda blokada
                // gdyby byl jedynym polaczeniem skrzyzowania.
                1800
            } else {
                0
            };
            let next_cost = cost.saturating_add(weight).saturating_add(penalty);
            if next_cost < *dist.get(&next).unwrap_or(&i32::MAX) {
                dist.insert(next, next_cost);
                prev.insert(next, node);
                heap.push(DijkstraState {
                    cost: next_cost,
                    node: next,
                });
            }
        }
    }

    let end = reached?;
    let mut path = vec![end];
    let mut cur = end;
    while cur != start {
        cur = *prev.get(&cur)?;
        path.push(cur);
    }
    path.reverse();

    // Przeliczamy realny czas bez sztucznej kary Dijkstry.
    let mut secs = Vec::with_capacity(path.len());
    secs.push(0);
    let mut acc = 0;
    for w in 0..path.len() - 1 {
        let u = path[w];
        let v = path[w + 1];
        let edge_sec = adj[u]
            .iter()
            .find(|&&(to, _)| to == v)
            .map(|&(_, sec)| sec)
            .unwrap_or(60);
        acc += edge_sec;
        secs.push(acc);
    }

    Some((path, secs))
}

fn observe_detour_vehicle(cand: &mut DetourCandidate, veh: &VehicleSnapshot, now_ms: i64) {
    if cand.stops.len() < 3 {
        return;
    }
    let last_idx = cand.stops.len() - 1;

    // Sprawdzamy, czy pojazd jest przy przystanku objazdowym lub przy pominietym przystanku.
    let mut nearest_detour: Option<(usize, f64)> = None;
    for (idx, stop) in cand.stops.iter().enumerate() {
        let d = haversine_m(veh.lat, veh.lon, stop.lat, stop.lon);
        if d <= DETOUR_STOP_RADIUS_M && nearest_detour.map(|(_, bd)| d < bd).unwrap_or(true) {
            nearest_detour = Some((idx, d));
        }
    }

    let hit_omitted = cand.omitted_stops.iter().any(|os| {
        let d = haversine_m(veh.lat, veh.lon, os.lat, os.lon);
        d <= OMITTED_STOP_RADIUS_M
    });

    let prog = cand
        .vehicle_progress
        .entry(veh.vehicle_id.clone())
        .or_insert_with(|| VehicleProgress {
            started_from_ms: None,
            max_detour_idx: 0,
            hit_inner_indices: HashSet::new(),
            hit_offsets_sec: HashMap::new(),
            hit_omitted_in_run: false,
            hit_normal_from_ms: None,
            hit_shortened_turn_ms: None,
            last_seen_ms: now_ms,
        });
    prog.last_seen_ms = now_ms;

    if hit_omitted {
        prog.hit_omitted_in_run = true;
        if prog.hit_normal_from_ms.is_some() {
            // Pojazd pojechal stara trasa przez pominiety przystanek.
        }
    }

    if let Some((idx, _)) = nearest_detour {
        if idx == 0 {
            prog.started_from_ms = Some(now_ms);
            prog.hit_normal_from_ms = Some(now_ms);
            prog.max_detour_idx = 0;
            prog.hit_inner_indices.clear();
            prog.hit_offsets_sec.clear();
            prog.hit_omitted_in_run = false;
        } else if idx < last_idx {
            // Akceptujemy tez sytuacje, gdy pierwszy odczyt zlapal pojazd juz na wjezdzie w objazd.
            if prog.started_from_ms.is_none() && idx <= 2 {
                let backdated = now_ms - (cand.stops[idx].base_offset_sec as i64) * 1000;
                prog.started_from_ms = Some(backdated);
            }
            if let Some(start_ms) = prog.started_from_ms {
                if idx >= prog.max_detour_idx {
                    prog.max_detour_idx = idx;
                    prog.hit_inner_indices.insert(idx);
                    let elapsed = ((now_ms - start_ms) / 1000) as i32;
                    if elapsed > 0 && elapsed < 7200 {
                        prog.hit_offsets_sec.entry(idx).or_insert(elapsed);
                    }
                }
            }
        } else if idx == last_idx {
            let inner_count = last_idx.saturating_sub(1);
            let min_inner_needed = if inner_count >= 2 { 2 } else { 1 };
            let confirmed_detour = prog.started_from_ms.is_some()
                && !prog.hit_omitted_in_run
                && prog.hit_inner_indices.len() >= min_inner_needed;
            let confirmed_normal =
                prog.hit_normal_from_ms.is_some() && prog.hit_omitted_in_run && prog.hit_inner_indices.is_empty();

            let start_ms_opt = prog.started_from_ms;
            let offsets_clone = prog.hit_offsets_sec.clone();

            // Resetujemy sledzenie na kolejna petle pojazdu.
            prog.started_from_ms = None;
            prog.hit_normal_from_ms = None;
            prog.max_detour_idx = 0;
            prog.hit_inner_indices.clear();
            prog.hit_offsets_sec.clear();
            prog.hit_omitted_in_run = false;

            if confirmed_detour {
                let total_sec = start_ms_opt
                    .map(|s| ((now_ms - s) / 1000) as i32)
                    .filter(|&s| s > 20 && s < 7200);
                let mut obs = offsets_clone;
                if let Some(tot) = total_sec {
                    obs.insert(last_idx, tot);
                }
                record_confirmed_pass(
                    cand,
                    ConfirmedPass {
                        vehicle_id: veh.vehicle_id.clone(),
                        completed_at_ms: now_ms,
                        observed_offsets: obs,
                        total_duration_sec: total_sec,
                    },
                    now_ms,
                );
            } else if confirmed_normal {
                record_normal_pass(cand, &veh.vehicle_id, now_ms);
            }
        }
    }
}

fn observe_shortened_vehicle(cand: &mut DetourCandidate, veh: &VehicleSnapshot, now_ms: i64) {
    let Some(to_stop) = cand.to_stop.clone() else {
        return;
    };
    let at_turn = haversine_m(veh.lat, veh.lon, to_stop.lat, to_stop.lon) <= DETOUR_STOP_RADIUS_M;
    let in_omitted = cand
        .omitted_stops
        .iter()
        .any(|os| haversine_m(veh.lat, veh.lon, os.lat, os.lon) <= OMITTED_STOP_RADIUS_M);

    let prog = cand
        .vehicle_progress
        .entry(veh.vehicle_id.clone())
        .or_insert_with(|| VehicleProgress {
            started_from_ms: None,
            max_detour_idx: 0,
            hit_inner_indices: HashSet::new(),
            hit_offsets_sec: HashMap::new(),
            hit_omitted_in_run: false,
            hit_normal_from_ms: None,
            hit_shortened_turn_ms: None,
            last_seen_ms: now_ms,
        });
    prog.last_seen_ms = now_ms;

    if in_omitted {
        prog.hit_shortened_turn_ms = None;
        record_normal_pass(cand, &veh.vehicle_id, now_ms);
        return;
    }

    if at_turn {
        if prog.hit_shortened_turn_ms.is_none() {
            prog.hit_shortened_turn_ms = Some(now_ms);
        }
    } else if let Some(turn_ms) = prog.hit_shortened_turn_ms {
        // Jesli pojazd po 2+ min od skroconego kranca ruszyl z powrotem (poza krancem, nie w omitted),
        // mamy potwierdzenie skrocenia.
        if now_ms - turn_ms >= 90_000 {
            prog.hit_shortened_turn_ms = None;
            record_confirmed_pass(
                cand,
                ConfirmedPass {
                    vehicle_id: veh.vehicle_id.clone(),
                    completed_at_ms: now_ms,
                    observed_offsets: HashMap::new(),
                    total_duration_sec: None,
                },
                now_ms,
            );
        }
    }
}

fn observe_skipped_vehicle(cand: &mut DetourCandidate, veh: &VehicleSnapshot, now_ms: i64) {
    // Najszybszy i najpewniejszy sygnal: pojazd w feedzie zbiorkom/kp nadaje upcoming_stops
    // zawierajace przystanek przed/po, bez pomijanego przystanku.
    if !veh.upcoming_stops.is_empty() {
        let upcoming_norms: HashSet<String> = veh
            .upcoming_stops
            .iter()
            .map(|u| normalize_stop_name(&u.name))
            .collect();
        let has_from = cand
            .from_stop
            .as_ref()
            .map(|s| upcoming_norms.contains(&normalize_stop_name(&s.name)))
            .unwrap_or(false);
        let has_to = cand
            .to_stop
            .as_ref()
            .map(|s| upcoming_norms.contains(&normalize_stop_name(&s.name)))
            .unwrap_or(false);
        let has_omitted = cand
            .omitted_stops
            .iter()
            .any(|os| upcoming_norms.contains(&normalize_stop_name(&os.name)));

        if has_from && has_to {
            if !has_omitted {
                record_confirmed_pass(
                    cand,
                    ConfirmedPass {
                        vehicle_id: veh.vehicle_id.clone(),
                        completed_at_ms: now_ms,
                        observed_offsets: HashMap::new(),
                        total_duration_sec: None,
                    },
                    now_ms,
                );
            } else {
                record_normal_pass(cand, &veh.vehicle_id, now_ms);
            }
        }
    }
}

fn observe_cancelled_candidate(
    cand: &mut DetourCandidate,
    line_vehicles: Option<&Vec<&VehicleSnapshot>>,
    mode_active_count: usize,
    now_ms: i64,
) {
    // Wymagamy aktywnego GPS miasta dla danego srodka transportu (>= 10 pojazdow),
    // zeby brak zasilania API nie zostal uznany za zawieszenie linii.
    if mode_active_count < 10 {
        return;
    }
    let count = line_vehicles.map(|v| v.len()).unwrap_or(0);
    if count > 0 {
        // Linia jednak jezdzi: natychmiast zdejmujemy zawieszenie.
        cand.empty_line_checks_ms.clear();
        cand.verified_at_ms = None;
        return;
    }
    let last_check = cand.empty_line_checks_ms.last().copied().unwrap_or(0);
    if now_ms - last_check >= 5 * 60 * 1000 {
        cand.empty_line_checks_ms.push(now_ms);
        cand.last_confirmed_ms = Some(now_ms);
        if cand.empty_line_checks_ms.len() as u32 >= MIN_DETOUR_CONFIRMATIONS
            && cand.verified_at_ms.is_none()
        {
            cand.verified_at_ms = Some(now_ms);
        }
    }
}

fn record_confirmed_pass(cand: &mut DetourCandidate, pass: ConfirmedPass, now_ms: i64) {
    let recently_recorded = cand.confirmed_passes.iter().any(|p| {
        p.vehicle_id == pass.vehicle_id
            && (now_ms - p.completed_at_ms).abs() < SAME_VEHICLE_COOLDOWN_MS
    });
    if recently_recorded {
        return;
    }
    cand.confirmed_passes.push(pass);
    cand.normal_passes.clear();
    cand.last_confirmed_ms = Some(now_ms);
    cand.recompute_timings();
    if cand.confirmed_passes.len() as u32 >= MIN_DETOUR_CONFIRMATIONS
        && cand.verified_at_ms.is_none()
    {
        cand.verified_at_ms = Some(now_ms);
        info!(
            id = %cand.id,
            line = %cand.line,
            change = %cand.change,
            confirmations = cand.confirmed_passes.len(),
            detour_sec = cand.detour_duration_sec,
            normal_sec = cand.normal_duration_sec,
            "Zweryfikowano objazd przez live GPS (>= 3 przejazdy)"
        );
    }
}

fn record_normal_pass(cand: &mut DetourCandidate, vehicle_id: &str, now_ms: i64) {
    let recently_recorded = cand
        .normal_passes
        .iter()
        .any(|(vid, ts)| vid == vehicle_id && (now_ms - *ts).abs() < SAME_VEHICLE_COOLDOWN_MS);
    if recently_recorded {
        return;
    }
    cand.normal_passes.push((vehicle_id.to_string(), now_ms));
    if cand.normal_passes.len() >= NORMAL_PASSES_TO_REVOKE as usize {
        if cand.verified_at_ms.is_some() {
            info!(
                id = %cand.id,
                line = %cand.line,
                "Zdjeto weryfikacje objazdu (3 przejazdy po stalej trasie)"
            );
        }
        cand.confirmed_passes.clear();
        cand.verified_at_ms = None;
    }
}

fn normalized_direction(lc_dir: Option<&str>, headsign: &str) -> Option<String> {
    let raw = lc_dir.map(str::trim).unwrap_or("");
    let norm = normalize_stop_name(raw);
    if !raw.is_empty() && norm != "both" && !norm.contains("oba") && !norm.contains("obu kierunk") {
        return Some(raw.to_string());
    }
    let hs = headsign.trim();
    if hs.is_empty() {
        None
    } else {
        Some(hs.to_string())
    }
}

fn route_type_to_mode(route_type: i32) -> &'static str {
    match route_type {
        0 => "tram",
        1 => "subway",
        2 => "train",
        11 => "trolleybus",
        _ => "bus",
    }
}

pub fn normalize_line(raw: &str) -> String {
    raw.trim().to_ascii_uppercase()
}

/// Normalizuje polskie nazwy przystankow i usuwa koncowy kod slupka (np. "01", "02/03").
pub fn normalize_stop_name(raw: &str) -> String {
    let folded: String = raw
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'ą' => 'a',
            'ć' => 'c',
            'ę' => 'e',
            'ł' => 'l',
            'ń' => 'n',
            'ó' => 'o',
            'ś' => 's',
            'ź' | 'ż' => 'z',
            'a'..='z' | '0'..='9' => c,
            _ => ' ',
        })
        .collect();

    let mut tokens: Vec<&str> = folded.split_whitespace().collect();
    // Usuwamy prefiksy "ul", "al", "pl" i koncowe numery slupkow typu "01", "02".
    while let Some(&first) = tokens.first() {
        if matches!(first, "ul" | "ulica" | "al" | "aleja" | "pl" | "plac" | "os" | "osiedle")
            && tokens.len() > 1
        {
            tokens.remove(0);
        } else {
            break;
        }
    }
    while let Some(&last) = tokens.last() {
        let is_platform = last.len() <= 3
            && last.chars().all(|c| c.is_ascii_digit())
            && last.parse::<u32>().map(|n| n <= 99).unwrap_or(false)
            && tokens.len() > 1;
        if is_platform {
            tokens.pop();
        } else {
            break;
        }
    }
    tokens.join(" ")
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    if let Ok(ts) = raw.trim().parse::<jiff::Timestamp>() {
        return Some(ts.as_millisecond());
    }
    None
}

fn round_coord(v: f64) -> f64 {
    (v * 100_000.0).round() / 100_000.0
}

fn haversine_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    const R: f64 = 6_371_000.0;
    let dlat = (lat2 - lat1).to_radians();
    let dlon = (lon2 - lon1).to_radians();
    let a = (dlat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (dlon / 2.0).sin().powi(2);
    2.0 * R * a.sqrt().asin()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_graph() -> CityGtfsGraph {
        // Siatka: A -> B -> C -> D (stara trasa linii 3)
        // Objazd: A -> X -> Y -> D (po krawedziach innej linii tramwajowej)
        let defs = [
            ("sA", "Kazimierza Wielkiego", 51.1090, 17.0280),
            ("sB", "Rynek", 51.1100, 17.0320),
            ("sC", "Swidnicka", 51.1095, 17.0350),
            ("sD", "Olawska", 51.1085, 17.0390),
            ("sX", "Krupnicza", 51.1060, 17.0295),
            ("sY", "Plac Teatralny", 51.1055, 17.0345),
        ];
        let mut stops = Vec::new();
        let mut by_norm: HashMap<String, Vec<usize>> = HashMap::new();
        for (idx, (id, name, lat, lon)) in defs.iter().enumerate() {
            let norm = normalize_stop_name(name);
            by_norm.entry(norm.clone()).or_default().push(idx);
            stops.push(GraphStop {
                stop_id: (*id).to_string(),
                name: (*name).to_string(),
                norm,
                lat: *lat,
                lon: *lon,
            });
        }
        let mut edges_tram = vec![Vec::new(); stops.len()];
        edges_tram[0].push((1, 80));
        edges_tram[1].push((2, 80));
        edges_tram[2].push((3, 80));
        // Objazdowe torowisko
        edges_tram[0].push((4, 100));
        edges_tram[4].push((5, 110));
        edges_tram[5].push((3, 120));

        let mut line_patterns = HashMap::new();
        line_patterns.insert(
            "3".to_string(),
            vec![LinePattern {
                mode: "tram".to_string(),
                headsign: "Ksieze Male".to_string(),
                stops: vec![0, 1, 2, 3],
                cum_sec: vec![0, 80, 160, 240],
            }],
        );
        CityGtfsGraph {
            stops,
            by_norm,
            edges_tram,
            edges_bus: vec![Vec::new(); 6],
            line_patterns,
            loaded_at_ms: 1_000_000,
            etag: "v1".to_string(),
        }
    }

    fn mk_veh(vid: &str, line: &str, lat: f64, lon: f64, ts: i64) -> VehicleSnapshot {
        VehicleSnapshot {
            city: "wroclaw".to_string(),
            vehicle_id: vid.to_string(),
            line: line.to_string(),
            mode: "tram".to_string(),
            lat,
            lon,
            bearing: None,
            delay_sec: Some(0),
            timestamp_ms: ts,
            headsign: None,
            brigade: None,
            model: None,
            agency: None,
            current_stop: None,
            next_stop: None,
            upcoming_stops: Vec::new(),
            source: "zbiorkom".to_string(),
            is_rail: false,
        }
    }

    #[test]
    fn detour_requires_three_independent_passes_and_revokes_on_normal() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-test.db"));
        engine.set_city_graph("wroclaw", sample_graph());

        let feed = DisruptionsFeed {
            alerts: vec![DisruptionAlertRaw {
                id: "alert-1".to_string(),
                headline: "Objazd linii 3 przez Plac Teatralny".to_string(),
                is_resolved: false,
                is_transit_alert: Some(true),
                valid_from: None,
                valid_to: None,
                line_changes: vec![LineChangeRaw {
                    line: "3".to_string(),
                    direction: Some("Ksieze Male".to_string()),
                    change: "detour".to_string(),
                    from_stop: Some("Kazimierza Wielkiego".to_string()),
                    to_stop: Some("Olawska".to_string()),
                    via: Some(vec!["Krupnicza".to_string(), "Plac Teatralny".to_string()]),
                    omitted_stops: vec!["Rynek".to_string(), "Swidnicka".to_string()],
                    temporary_stops: Vec::new(),
                    hours: Vec::new(),
                }],
            }],
        };

        let t0 = 1_700_000_000_000_i64;
        let count = engine.apply_disruptions_feed("wroclaw", &feed, "e1".to_string(), t0);
        assert_eq!(count, 1);
        assert!(engine.export_verified("wroclaw", t0).is_empty());

        // 2 przejazdy: jeszcze NIE zweryfikowany (wymagamy >= 3).
        for (i, vid) in ["v1", "v2"].iter().enumerate() {
            let base = t0 + (i as i64) * 60_000;
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1090, 17.0280, base)], base);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1060, 17.0295, base + 120_000)], base + 120_000);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1055, 17.0345, base + 240_000)], base + 240_000);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1085, 17.0390, base + 360_000)], base + 360_000);
        }
        assert!(engine.export_verified("wroclaw", t0 + 500_000).is_empty());

        // 3. niezalezny pojazd potwierdza objazd!
        let base3 = t0 + 600_000;
        engine.observe_vehicles("wroclaw", &[mk_veh("v3", "3", 51.1090, 17.0280, base3)], base3);
        engine.observe_vehicles("wroclaw", &[mk_veh("v3", "3", 51.1060, 17.0295, base3 + 120_000)], base3 + 120_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("v3", "3", 51.1055, 17.0345, base3 + 240_000)], base3 + 240_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("v3", "3", 51.1085, 17.0390, base3 + 360_000)], base3 + 360_000);

        let verified = engine.export_verified("wroclaw", base3 + 370_000);
        assert_eq!(verified.len(), 1);
        assert_eq!(verified[0].confirmations, 3);
        assert_eq!(verified[0].stops.len(), 4);
        assert_eq!(verified[0].normal_duration_sec, 240);
        // Zmierzone 360 s (blended z bazowym 330 s -> ~353 s), delta > 0.
        assert!(verified[0].detour_duration_sec >= 340);
        assert!(verified[0].delta_sec > 80);

        // 3 niezalezne przejazdy po starej trasie zdejmuja objazd.
        for (i, vid) in ["v4", "v5", "v6"].iter().enumerate() {
            let b = base3 + 500_000 + (i as i64) * 60_000;
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1090, 17.0280, b)], b);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1100, 17.0320, b + 80_000)], b + 80_000);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1085, 17.0390, b + 200_000)], b + 200_000);
        }
        assert!(engine.export_verified("wroclaw", base3 + 900_000).is_empty());
    }

    #[test]
    fn resolves_anchors_when_from_and_to_are_missing() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-test2.db"));
        engine.set_city_graph("wroclaw", sample_graph());
        let feed = DisruptionsFeed {
            alerts: vec![DisruptionAlertRaw {
                id: "alert-2".to_string(),
                headline: "Objazd bez jawnych kotwic".to_string(),
                is_resolved: false,
                is_transit_alert: Some(true),
                valid_from: None,
                valid_to: None,
                line_changes: vec![LineChangeRaw {
                    line: "3".to_string(),
                    direction: Some("Ksieze Male".to_string()),
                    change: "detour".to_string(),
                    from_stop: None,
                    to_stop: None,
                    via: Some(vec![
                        "Kazimierza Wielkiego".to_string(),
                        "Krupnicza".to_string(),
                        "Plac Teatralny".to_string(),
                        "Olawska".to_string(),
                    ]),
                    omitted_stops: Vec::new(),
                    temporary_stops: Vec::new(),
                    hours: Vec::new(),
                }],
            }],
        };
        let count = engine.apply_disruptions_feed("wroclaw", &feed, "e2".to_string(), 1_700_000_000_000);
        assert_eq!(count, 1);
    }
}
