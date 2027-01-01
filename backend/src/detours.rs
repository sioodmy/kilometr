use dashmap::DashMap;
use flate2::read::GzDecoder;
use jiff::civil::Weekday;
use reqwest::{Client, StatusCode};
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use tracing::{debug, info};

use crate::models::{
    DetourHoursExport, DetourStopExport, DetourStopRefExport, VehicleSnapshot,
    VerifiedDetourExport, VerifiedTemporaryLineExport,
};

/// Minimalna liczba niezaleznych przejazdow GPS potwierdzajacych objazd.
pub const MIN_DETOUR_CONFIRMATIONS: u32 = 3;
/// Minimalny odstep (ms), po ktorym ten sam pojazd moze dodac kolejne potwierdzenie (nowy obieg).
const SAME_VEHICLE_COOLDOWN_MS: i64 = 30 * 60 * 1000;
/// Czas waznosci zebranych potwierdzen przejazdow (ms).
const PASS_TTL_MS: i64 = 6 * 3600 * 1000;
/// Okno czasowe (ms) na zebranie 3 przejazdow dla autonomicznego wykrycia objazdu.
const GPS_DETECT_WINDOW_MS: i64 = 60 * 60 * 1000;
/// Liczba przejazdow po starej trasie zdejmujaca weryfikacje objazdu.
const NORMAL_PASSES_TO_REVOKE: u32 = 3;
/// Promien zaliczenia przystanku na trasie objazdowej (metry).
const DETOUR_STOP_RADIUS_M: f64 = 165.0;
/// Promien wykrycia przejazdu przez pominiety przystanek (metry).
const OMITTED_STOP_RADIUS_M: f64 = 120.0;
/// Minimalny odstep od bazowej trasy (metry) dla przystanku spoza wzorca.
const OFF_ROUTE_MIN_DIST_M: f64 = 140.0;
/// Maksymalny czas postoju pojazdu bez postepu w sledzeniu objazdu (ms).
const MAX_NO_PROGRESS_MS: i64 = 4 * 60 * 1000;
/// Maksymalne oddalenie pojazdu od korytarza objazdu przed resetem (metry).
const MAX_CORRIDOR_DEVIATION_M: f64 = 700.0;
/// Minimalny ruch (metry) uznawany za postep pojazdu i nowy punkt polilinii.
const TRACK_MIN_STEP_M: f64 = 35.0;
/// Twardy limit surowych punktow sladu GPS na jeden przejazd.
const TRACK_MAX_RAW_POINTS: usize = 120;
/// Tolerancja upraszczania Douglas-Peuckerem (metry).
const TRACK_DP_TOLERANCE_M: f64 = 12.0;
/// Maksymalna liczba punktow eksportowanej polilinii.
const TRACK_MAX_EXPORT_POINTS: usize = 60;
/// Maksymalna liczba zapamietanych bledow backtestu (MAE).
const MAX_BACKTEST_ERRORS: usize = 20;
/// Prog sredniego bledu bezwzglednego (s) wycofujacy weryfikacje objazdu.
const MAE_REVOCATION_THRESHOLD_SEC: i32 = 180;
/// Minimalna liczba probek backtestu wymagana do cofniecia przez MAE.
const MIN_BACKTEST_SAMPLES_FOR_REVOKE: usize = 3;
/// Minimalny margines czasowy (s) od startu/konca kursowania linii dla `cancelled`.
const CANCELLED_HOURS_MARGIN_SEC: i32 = 600;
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
    pub already_in_gtfs: bool,
    #[serde(default)]
    pub valid_from: Option<String>,
    #[serde(default)]
    pub valid_to: Option<String>,
    #[serde(default)]
    pub line_changes: Vec<LineChangeRaw>,
    #[serde(default)]
    pub temporary_lines: Vec<TemporaryLineRaw>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TemporaryLineRaw {
    pub line: String,
    #[serde(default)]
    pub via: Vec<String>,
    #[serde(default)]
    pub frequency_min: Option<i32>,
    #[serde(default)]
    pub hours: Vec<DisruptionHoursRaw>,
    #[serde(default)]
    pub details: Option<String>,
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
    pub source: String,
    pub verified: bool,
    pub confirmations: u32,
    pub required_confirmations: u32,
    pub normal_passes: u32,
    pub stops_count: usize,
    pub normal_duration_sec: i32,
    pub detour_duration_sec: i32,
    pub delta_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mae_sec: Option<i32>,
    pub confidence: f32,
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
    pub temporary_lines: Vec<VerifiedTemporaryLineExport>,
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
    /// Dominujacy srodek transportu linii (klucz: znormalizowany numer linii).
    pub line_modes: HashMap<String, String>,
    /// Aktywne dzis godziny kursowania linii (min dep_sec, max arr_sec w dobie GTFS).
    pub active_line_hours: HashMap<String, (i32, i32)>,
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
    /// Uproszczony slad GPS przejazdu (Douglas-Peucker, max 60 pkt).
    track: Vec<[f64; 2]>,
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
    last_progress_ms: i64,
    last_lat: f64,
    last_lon: f64,
    track: Vec<[f64; 2]>,
}

impl VehicleProgress {
    fn new(now_ms: i64, lat: f64, lon: f64) -> Self {
        Self {
            started_from_ms: None,
            max_detour_idx: 0,
            hit_inner_indices: HashSet::new(),
            hit_offsets_sec: HashMap::new(),
            hit_omitted_in_run: false,
            hit_normal_from_ms: None,
            hit_shortened_turn_ms: None,
            last_seen_ms: now_ms,
            last_progress_ms: now_ms,
            last_lat: lat,
            last_lon: lon,
            track: Vec::new(),
        }
    }

    fn reset_detour_run(&mut self) {
        self.started_from_ms = None;
        self.hit_normal_from_ms = None;
        self.max_detour_idx = 0;
        self.hit_inner_indices.clear();
        self.hit_offsets_sec.clear();
        self.hit_omitted_in_run = false;
        self.track.clear();
    }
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
    source: String,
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
    /// Ostatnie bledy bezwzgledne czasu (s) miedzy prognoza a pomiarem live.
    backtest_errors_sec: Vec<i32>,
    mae_sec: Option<i32>,
    /// Dla `cancelled`: kolejne okna (co >= 5 min) z aktywnym GPS miasta i 0 pojazdami tej linii.
    empty_line_checks_ms: Vec<i64>,
    vehicle_progress: HashMap<String, VehicleProgress>,
}

impl DetourCandidate {
    fn is_verified(&self, now_ms: i64) -> bool {
        if !self.is_within_validity_window(now_ms) {
            return false;
        }
        if self.change == "detour"
            && self.backtest_errors_sec.len() >= MIN_BACKTEST_SAMPLES_FOR_REVOKE
            && self.mae_sec.unwrap_or(0) > MAE_REVOCATION_THRESHOLD_SEC
        {
            return false;
        }
        self.confirmations_count() >= MIN_DETOUR_CONFIRMATIONS
            && self.normal_passes.len() < NORMAL_PASSES_TO_REVOKE as usize
    }

    fn confidence(&self) -> f32 {
        compute_confidence(self.mae_sec)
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
        let pass_ttl = if self.source == "gps_detected" && self.verified_at_ms.is_none() {
            GPS_DETECT_WINDOW_MS
        } else {
            PASS_TTL_MS
        };
        self.confirmed_passes
            .retain(|p| now_ms - p.completed_at_ms <= pass_ttl);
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
        let base_total = self.stops[last_idx].base_offset_sec.max(60);

        // Zbieramy zmierzone mediany czasow od from_stop po odfiltrowaniu outlierow.
        let mut measured: HashMap<usize, i32> = HashMap::new();
        measured.insert(0, 0);
        for idx in 1..=last_idx {
            let base = self.stops[idx].base_offset_sec.max(30);
            let mut samples: Vec<i32> = self
                .confirmed_passes
                .iter()
                .filter_map(|p| p.observed_offsets.get(&idx).copied())
                .filter(|&s| {
                    if idx == last_idx {
                        is_valid_total_duration(s, base_total)
                    } else {
                        is_valid_stop_offset(s, base)
                    }
                })
                .collect();
            if idx == last_idx {
                for p in &self.confirmed_passes {
                    if let Some(tot) = p.total_duration_sec {
                        if is_valid_total_duration(tot, base_total)
                            && !p.observed_offsets.contains_key(&idx)
                        {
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
                // Wygladzenie 75% live + 25% graf, z zachowaniem monotonicznosci.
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

    fn best_geometry(&self) -> Vec<[f64; 2]> {
        let tracks: Vec<&[[f64; 2]]> = self
            .confirmed_passes
            .iter()
            .filter(|p| p.track.len() >= 2)
            .map(|p| p.track.as_slice())
            .collect();
        select_medoid_track(&tracks)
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
            source: self.source.clone(),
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
            mae_sec: self.mae_sec,
            confidence: self.confidence(),
            geometry: self.best_geometry(),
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
            source: self.source.clone(),
            verified: self.is_verified(now_ms),
            confirmations: self.confirmations_count(),
            required_confirmations: MIN_DETOUR_CONFIRMATIONS,
            normal_passes: self.normal_passes.len() as u32,
            stops_count: self.stops.len(),
            normal_duration_sec: self.normal_duration_sec,
            detour_duration_sec: self.detour_duration_sec,
            delta_sec,
            mae_sec: self.mae_sec,
            confidence: self.confidence(),
            verified_at_ms: self.verified_at_ms,
            last_confirmed_ms: self.last_confirmed_ms,
            valid_from_ms: self.valid_from_ms,
            valid_until_ms: self.valid_until_ms,
        }
    }
}

/// Stan sledzenia jednego pojazdu pod katem nieogloszonego objazdu bez komunikatu MPK.
#[derive(Debug, Clone)]
struct GpsPatternTracker {
    pat_idx: usize,
    anchor_from_pos: usize,
    anchor_from_ms: i64,
    off_route_stops: Vec<(usize, i32)>,
    hit_omitted: bool,
    last_seen_ms: i64,
    last_progress_ms: i64,
    last_lat: f64,
    last_lon: f64,
    track: Vec<[f64; 2]>,
}

/// Kandydat linii zastepczej (np. 701 "Za tramwaj") spoza GTFS.
#[derive(Debug, Clone)]
struct TemporaryLineCandidate {
    id: String,
    alert_id: String,
    headline: String,
    line: String,
    line_norm: String,
    mode: String,
    direction: Option<String>,
    stops: Vec<PlannedStop>,
    fallback_headway_sec: i32,
    valid_from_ms: Option<i64>,
    valid_until_ms: Option<i64>,
    hours: Vec<DetourHoursExport>,
    confirmed_passes: Vec<ConfirmedPass>,
    /// Zaobserwowane odjazdy z pierwszego przystanku: (vehicle_id, timestamp_ms, sec_of_day).
    departures: Vec<(String, i64, i32)>,
    vehicle_progress: HashMap<String, VehicleProgress>,
    /// Tymczasowe zbieranie przystankow gdy komunikat `via` nie dopasowal sie do nazw GTFS.
    discovery_stops: HashMap<String, Vec<(usize, i32)>>,
    verified_at_ms: Option<i64>,
    last_confirmed_ms: Option<i64>,
}

impl TemporaryLineCandidate {
    fn is_within_validity_window(&self, now_ms: i64) -> bool {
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

    fn is_verified(&self, now_ms: i64) -> bool {
        self.is_within_validity_window(now_ms)
            && self.stops.len() >= 2
            && self.confirmed_passes.len() as u32 >= MIN_DETOUR_CONFIRMATIONS
    }

    fn prune_stale(&mut self, now_ms: i64) {
        self.confirmed_passes
            .retain(|p| now_ms - p.completed_at_ms <= PASS_TTL_MS);
        self.departures
            .retain(|(_, ts, _)| now_ms - *ts <= PASS_TTL_MS);
        self.vehicle_progress
            .retain(|_, vp| now_ms - vp.last_seen_ms <= MAX_TRACK_IDLE_MS);
        if (self.confirmed_passes.len() as u32) < MIN_DETOUR_CONFIRMATIONS {
            self.verified_at_ms = None;
        }
    }

    fn recompute_timings(&mut self) {
        if self.stops.len() < 2 {
            return;
        }
        let last_idx = self.stops.len() - 1;
        let base_total = self.stops[last_idx].base_offset_sec.max(60);

        let mut measured: HashMap<usize, i32> = HashMap::new();
        measured.insert(0, 0);
        for idx in 1..=last_idx {
            let base = self.stops[idx].base_offset_sec.max(30);
            let mut samples: Vec<i32> = self
                .confirmed_passes
                .iter()
                .filter_map(|p| p.observed_offsets.get(&idx).copied())
                .filter(|&s| {
                    if idx == last_idx {
                        is_valid_total_duration(s, base_total)
                    } else {
                        is_valid_stop_offset(s, base)
                    }
                })
                .collect();
            if idx == last_idx {
                for p in &self.confirmed_passes {
                    if let Some(tot) = p.total_duration_sec {
                        if is_valid_total_duration(tot, base_total)
                            && !p.observed_offsets.contains_key(&idx)
                        {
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
    }

    fn compute_headway_sec(&self) -> i32 {
        if self.departures.len() < 2 {
            return self.fallback_headway_sec;
        }
        let mut sorted: Vec<i64> = self.departures.iter().map(|(_, ts, _)| *ts).collect();
        sorted.sort_unstable();
        let mut gaps: Vec<i32> = sorted
            .windows(2)
            .map(|w| ((w[1] - w[0]) / 1000) as i32)
            .filter(|&dt| (60..=7200).contains(&dt))
            .collect();
        if gaps.is_empty() {
            return self.fallback_headway_sec;
        }
        gaps.sort_unstable();
        gaps[gaps.len() / 2].clamp(180, 3600)
    }

    fn last_observed_departure_sec(&self) -> Option<i32> {
        self.departures
            .iter()
            .max_by_key(|(_, ts, _)| *ts)
            .map(|(_, _, sec)| *sec)
    }

    fn best_geometry(&self) -> Vec<[f64; 2]> {
        let tracks: Vec<&[[f64; 2]]> = self
            .confirmed_passes
            .iter()
            .filter(|p| p.track.len() >= 2)
            .map(|p| p.track.as_slice())
            .collect();
        select_medoid_track(&tracks)
    }

    fn to_export(&self) -> VerifiedTemporaryLineExport {
        VerifiedTemporaryLineExport {
            id: self.id.clone(),
            alert_id: self.alert_id.clone(),
            headline: self.headline.clone(),
            line: self.line.clone(),
            mode: self.mode.clone(),
            direction: self.direction.clone(),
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
            headway_sec: self.compute_headway_sec(),
            last_observed_departure_sec: self.last_observed_departure_sec(),
            confirmations: self.confirmed_passes.len() as u32,
            geometry: self.best_geometry(),
            verified_at_ms: self.verified_at_ms.unwrap_or(0),
            last_confirmed_ms: self.last_confirmed_ms.unwrap_or(0),
            valid_from_ms: self.valid_from_ms,
            valid_until_ms: self.valid_until_ms,
            hours: self.hours.clone(),
        }
    }
}

struct CityDetourState {
    candidates: Vec<DetourCandidate>,
    gps_candidates: HashMap<String, DetourCandidate>,
    gps_trackers: HashMap<(String, String), GpsPatternTracker>,
    temporary_lines: Vec<TemporaryLineCandidate>,
    disruptions_etag: String,
    last_refresh_ms: i64,
}

impl Default for CityDetourState {
    fn default() -> Self {
        Self {
            candidates: Vec::new(),
            gps_candidates: HashMap::new(),
            gps_trackers: HashMap::new(),
            temporary_lines: Vec::new(),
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

    /// Lekki dostep read-only do grafu GTFS miasta dla innych modulow (bez klonowania calego grafu).
    pub fn with_city_graph<R>(&self, city: &str, f: impl FnOnce(&CityGtfsGraph) -> R) -> Option<R> {
        self.graphs.get(city).map(|g| f(g.value()))
    }

    /// Zwraca aktywne dzis okna kursowania linii wraz z trybem (mode, first_sec, last_sec).
    pub fn active_line_hours_with_modes(&self, city: &str) -> HashMap<String, (String, i32, i32)> {
        self.graphs
            .get(city)
            .map(|g| {
                g.active_line_hours
                    .iter()
                    .map(|(line, &(first_sec, last_sec))| {
                        let mode = g
                            .line_modes
                            .get(line)
                            .cloned()
                            .unwrap_or_else(|| "bus".to_string());
                        (line.clone(), (mode, first_sec, last_sec))
                    })
                    .collect()
            })
            .unwrap_or_default()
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
        let built_temp = build_temporary_lines_from_feed(graph, feed, now_ms);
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
                    cand.backtest_errors_sec = prev.backtest_errors_sec;
                    cand.mae_sec = prev.mae_sec;
                    cand.empty_line_checks_ms = prev.empty_line_checks_ms;
                    cand.vehicle_progress = prev.vehicle_progress;
                    cand.recompute_timings();
                }
            }
            merged.push(cand);
        }

        let mut existing_temp: HashMap<String, TemporaryLineCandidate> = guard
            .temporary_lines
            .drain(..)
            .map(|t| (t.id.clone(), t))
            .collect();
        let mut merged_temp = Vec::with_capacity(built_temp.len());
        for mut tl in built_temp {
            if let Some(mut prev) = existing_temp.remove(&tl.id) {
                prev.prune_stale(now_ms);
                let same_stops = prev.stops.len() == tl.stops.len()
                    && prev
                        .stops
                        .iter()
                        .zip(tl.stops.iter())
                        .all(|(a, b)| a.stop_id == b.stop_id);
                if same_stops || tl.stops.len() < 2 {
                    if tl.stops.len() < 2 && prev.stops.len() >= 2 {
                        tl.stops = prev.stops;
                    }
                    tl.confirmed_passes = prev.confirmed_passes;
                    tl.departures = prev.departures;
                    tl.vehicle_progress = prev.vehicle_progress;
                    tl.discovery_stops = prev.discovery_stops;
                    tl.verified_at_ms = prev.verified_at_ms;
                    tl.last_confirmed_ms = prev.last_confirmed_ms;
                    tl.recompute_timings();
                }
            }
            merged_temp.push(tl);
        }

        let count = merged.len();
        guard.candidates = merged;
        guard.temporary_lines = merged_temp;
        guard.disruptions_etag = etag;
        guard.last_refresh_ms = now_ms;
        count
    }

    /// Przetwarza biezaca migawke pojazdow GPS miasta i aktualizuje potwierdzenia objazdow.
    pub fn observe_vehicles(&self, city: &str, vehicles: &[VehicleSnapshot], now_ms: i64) {
        let graph_ref = self.graphs.get(city);
        let state_entry = self.states.entry(city.to_string()).or_insert_with(|| {
            RwLock::new(CityDetourState::default())
        });
        // Jesli nie ma ani grafu, ani kandydatow, nic nie obserwujemy.
        if graph_ref.is_none() {
            let empty = state_entry
                .read()
                .map(|s| s.candidates.is_empty() && s.temporary_lines.is_empty())
                .unwrap_or(true);
            if empty {
                return;
            }
        }
        let Ok(mut state) = state_entry.write() else {
            return;
        };

        let active_hours_opt: Option<&HashMap<String, (i32, i32)>> = graph_ref
            .as_ref()
            .map(|g| &g.active_line_hours)
            .filter(|m| !m.is_empty());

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
                observe_cancelled_candidate(
                    cand,
                    line_vehicles,
                    mode_active_count,
                    active_hours_opt,
                    now_ms,
                );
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

        // Obserwacja linii zastepczych spoza GTFS.
        if !state.temporary_lines.is_empty() {
            let graph_opt = graph_ref.as_ref().map(|g| g.value());
            for tl in &mut state.temporary_lines {
                tl.prune_stale(now_ms);
                if !tl.is_within_validity_window(now_ms) {
                    continue;
                }
                let Some(list) = by_line.get(&tl.line_norm) else {
                    continue;
                };
                for veh in list {
                    observe_temporary_line_vehicle(tl, graph_opt, veh, now_ms);
                }
            }
        }

        // Autonomiczne wykrywanie objazdow bez komunikatu MPK.
        if let Some(ref gr) = graph_ref {
            let graph = gr.value();
            observe_autonomous_gps_detours(city, graph, &mut state, &by_line, now_ms);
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
        let mut out: Vec<VerifiedDetourExport> = state
            .candidates
            .iter()
            .filter(|c| c.is_verified(now_ms))
            .map(|c| c.to_export())
            .collect();
        for gps_cand in state.gps_candidates.values() {
            if !gps_cand.is_verified(now_ms) {
                continue;
            }
            if has_overlapping_disruption(&state.candidates, gps_cand) {
                continue;
            }
            out.push(gps_cand.to_export());
        }
        out
    }

    /// Zwraca zweryfikowane linie zastepcze spoza GTFS (>= 3 przejazdy).
    pub fn export_verified_temporary_lines(
        &self,
        city: &str,
        now_ms: i64,
    ) -> Vec<VerifiedTemporaryLineExport> {
        let Some(state_lock) = self.states.get(city) else {
            return Vec::new();
        };
        let Ok(state) = state_lock.read() else {
            return Vec::new();
        };
        state
            .temporary_lines
            .iter()
            .filter(|t| t.is_verified(now_ms))
            .map(|t| t.to_export())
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
                temporary_lines: Vec::new(),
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
                temporary_lines: Vec::new(),
                candidates: Vec::new(),
            };
        };

        let mut verified: Vec<VerifiedDetourExport> = state
            .candidates
            .iter()
            .filter(|c| c.is_verified(now_ms))
            .map(|c| c.to_export())
            .collect();
        let mut candidates: Vec<DetourCandidateStatus> = state
            .candidates
            .iter()
            .map(|c| c.to_status(now_ms))
            .collect();
        for gps_cand in state.gps_candidates.values() {
            if has_overlapping_disruption(&state.candidates, gps_cand) {
                continue;
            }
            if gps_cand.is_verified(now_ms) {
                verified.push(gps_cand.to_export());
            }
            candidates.push(gps_cand.to_status(now_ms));
        }
        let temporary_lines: Vec<VerifiedTemporaryLineExport> = state
            .temporary_lines
            .iter()
            .filter(|t| t.is_verified(now_ms))
            .map(|t| t.to_export())
            .collect();
        CityDetoursResponse {
            city: city.to_string(),
            updated_at_ms: state.last_refresh_ms.max(now_ms),
            required_confirmations: MIN_DETOUR_CONFIRMATIONS,
            verified_count: verified.len(),
            candidates_count: candidates.len(),
            verified,
            temporary_lines,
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
                && (!a.temporary_lines.is_empty()
                    || a.line_changes.iter().any(|lc| {
                        if lc.change == "cancelled" && a.already_in_gtfs {
                            return false;
                        }
                        matches!(
                            lc.change.as_str(),
                            "detour" | "shortened" | "stops_skipped" | "cancelled"
                        )
                    }))
        });

        if !has_actionable {
            // Brak kandydatow: czyscimy stan komunikatow bez sciagania bazy GTFS.
            let entry = self
                .states
                .entry(city.to_string())
                .or_insert_with(|| RwLock::new(CityDetourState::default()));
            if let Ok(mut guard) = entry.write() {
                guard.candidates.clear();
                guard.temporary_lines.clear();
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

    // Wybieramy reprezentatywne kursy per (route_short, direction, headsign),
    // zeby uniknac skanowania wszystkich milionow wierszy stop_times dla wzorcow.
    let mut rep_trips: Vec<(String, String, String, String)> = Vec::new();
    let mut line_modes: HashMap<String, String> = HashMap::new();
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
            let norm = normalize_line(&short);
            if !norm.is_empty() {
                line_modes
                    .entry(norm.clone())
                    .or_insert_with(|| mode.to_string());
            }
            rep_trips.push((trip_id, norm, mode.to_string(), headsign));
        }
    }

    // Wyznaczamy aktywne dzis okna kursowania linii na podstawie calendar i calendar_dates.
    let active_line_hours = load_active_line_hours(&conn, now_ms);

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

    let mut active_line_hours = active_line_hours;
    stops.shrink_to_fit();
    by_norm.shrink_to_fit();
    for v in by_norm.values_mut() {
        v.shrink_to_fit();
    }
    edges_tram.shrink_to_fit();
    for v in &mut edges_tram {
        v.shrink_to_fit();
    }
    edges_bus.shrink_to_fit();
    for v in &mut edges_bus {
        v.shrink_to_fit();
    }
    line_patterns.shrink_to_fit();
    for v in line_patterns.values_mut() {
        v.shrink_to_fit();
    }
    line_modes.shrink_to_fit();
    active_line_hours.shrink_to_fit();

    Ok(CityGtfsGraph {
        stops,
        by_norm,
        edges_tram,
        edges_bus,
        line_patterns,
        line_modes,
        active_line_hours,
        loaded_at_ms: now_ms,
        etag,
    })
}

fn load_active_line_hours(conn: &Connection, now_ms: i64) -> HashMap<String, (i32, i32)> {
    let (today, weekday) = warsaw_date_and_weekday(now_ms);
    let active_services = match load_active_services(conn, &today, weekday) {
        Ok(s) if !s.is_empty() => s,
        _ => return HashMap::new(),
    };

    let mut active_trip_line: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT t.trip_id, t.service_id, r.short, r.type
         FROM trips t
         JOIN routes r ON r.route_id = t.route_id",
    ) {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i32>(3)?,
            ))
        }) {
            for (trip_id, service_id, short, route_type) in rows.flatten() {
                if !active_services.contains(&service_id) {
                    continue;
                }
                let mode = route_type_to_mode(route_type);
                if mode == "train" || mode == "subway" {
                    continue;
                }
                let norm = normalize_line(&short);
                if !norm.is_empty() {
                    active_trip_line.insert(trip_id, norm);
                }
            }
        }
    }
    if active_trip_line.is_empty() {
        return HashMap::new();
    }

    let mut hours: HashMap<String, (i32, i32)> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT trip_id, MIN(dep_sec), MAX(arr_sec) FROM stop_times GROUP BY trip_id",
    ) {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i32>(1)?,
                row.get::<_, i32>(2)?,
            ))
        }) {
            for (trip_id, min_dep, max_arr) in rows.flatten() {
                let Some(line_norm) = active_trip_line.get(&trip_id) else {
                    continue;
                };
                if max_arr <= min_dep {
                    continue;
                }
                hours
                    .entry(line_norm.clone())
                    .and_modify(|entry| {
                        entry.0 = entry.0.min(min_dep);
                        entry.1 = entry.1.max(max_arr);
                    })
                    .or_insert((min_dep, max_arr));
            }
        }
    }
    hours
}

fn load_active_services(
    conn: &Connection,
    today: &str,
    weekday: Weekday,
) -> Result<HashSet<String>, String> {
    let day_col = match weekday {
        Weekday::Monday => "mon",
        Weekday::Tuesday => "tue",
        Weekday::Wednesday => "wed",
        Weekday::Thursday => "thu",
        Weekday::Friday => "fri",
        Weekday::Saturday => "sat",
        Weekday::Sunday => "sun",
    };

    let mut active = HashSet::new();
    let sql = format!(
        "SELECT service_id FROM calendar
         WHERE {day_col} = 1
           AND (start_date = '' OR start_date <= ?1)
           AND (end_date = '' OR end_date >= ?1)"
    );
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map(params![today], |row| row.get::<_, String>(0)) {
            for sid in rows.flatten() {
                active.insert(sid);
            }
        }
    }

    if let Ok(mut stmt) =
        conn.prepare("SELECT service_id, exc FROM calendar_dates WHERE date = ?1")
    {
        if let Ok(rows) = stmt.query_map(params![today], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i32>(1)?))
        }) {
            for (sid, exc) in rows.flatten() {
                match exc {
                    1 => {
                        active.insert(sid);
                    }
                    2 => {
                        active.remove(&sid);
                    }
                    _ => {}
                }
            }
        }
    }

    Ok(active)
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
            if change == "cancelled" && alert.already_in_gtfs {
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
                        source: "disruption".to_string(),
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
                        backtest_errors_sec: Vec::new(),
                        mae_sec: None,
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
        source: "disruption".to_string(),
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
        backtest_errors_sec: Vec::new(),
        mae_sec: None,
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
        source: "disruption".to_string(),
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
        backtest_errors_sec: Vec::new(),
        mae_sec: None,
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
        source: "disruption".to_string(),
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
        backtest_errors_sec: Vec::new(),
        mae_sec: None,
        empty_line_checks_ms: Vec::new(),
        vehicle_progress: HashMap::new(),
    })
}

fn build_temporary_lines_from_feed(
    graph: &CityGtfsGraph,
    feed: &DisruptionsFeed,
    now_ms: i64,
) -> Vec<TemporaryLineCandidate> {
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

        for tl in &alert.temporary_lines {
            let line_norm = normalize_line(&tl.line);
            if line_norm.is_empty() || graph.line_patterns.contains_key(&line_norm) {
                continue;
            }
            let cand_id = format!("temp-line:{}:{}", alert.id, line_norm);
            if !seen_ids.insert(cand_id.clone()) {
                continue;
            }

            let stops = build_planned_stops_from_via(graph, &tl.via);
            let direction = stops.last().map(|s| s.name.clone());
            let fallback_headway_sec = tl
                .frequency_min
                .map(|m| (m * 60).clamp(180, 3600))
                .unwrap_or(900);
            let hours: Vec<DetourHoursExport> = tl
                .hours
                .iter()
                .map(|h| DetourHoursExport {
                    from: h.from.clone(),
                    to: h.to.clone(),
                })
                .collect();
            let headline = tl
                .details
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| alert.headline.clone());

            out.push(TemporaryLineCandidate {
                id: cand_id,
                alert_id: alert.id.clone(),
                headline,
                line: tl.line.clone(),
                line_norm,
                mode: "bus".to_string(),
                direction,
                stops,
                fallback_headway_sec,
                valid_from_ms,
                valid_until_ms,
                hours,
                confirmed_passes: Vec::new(),
                departures: Vec::new(),
                vehicle_progress: HashMap::new(),
                discovery_stops: HashMap::new(),
                verified_at_ms: None,
                last_confirmed_ms: None,
            });
        }
    }

    out
}

fn build_planned_stops_from_via(graph: &CityGtfsGraph, via: &[String]) -> Vec<PlannedStop> {
    let mut planned: Vec<PlannedStop> = Vec::new();
    let mut prev_idx: Option<usize> = None;
    let mut acc_sec = 0;

    for raw in via {
        let matched = find_stops_matching_name(graph, raw);
        if matched.is_empty() {
            continue;
        }
        let chosen_idx = match prev_idx {
            Some(pi) => pick_closest_node(graph, pi, &matched).unwrap_or(matched[0]),
            None => matched[0],
        };
        let s = &graph.stops[chosen_idx];
        if let Some(pi) = prev_idx {
            if graph.stops[pi].norm == s.norm {
                continue;
            }
            let dist_m = haversine_m(graph.stops[pi].lat, graph.stops[pi].lon, s.lat, s.lon);
            let step = ((dist_m / 5.5).round() as i32 + 25).clamp(30, 1200);
            acc_sec += step;
        }
        planned.push(PlannedStop {
            stop_id: s.stop_id.clone(),
            name: s.name.clone(),
            lat: s.lat,
            lon: s.lon,
            base_offset_sec: acc_sec,
            estimated_offset_sec: acc_sec,
            is_temporary: true,
        });
        prev_idx = Some(chosen_idx);
    }

    planned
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

    // Wyznaczamy najblizszy przystanek na trasie objazdowej oraz ogolna odleglosc od korytarza.
    let mut nearest_detour: Option<(usize, f64)> = None;
    let mut min_dist_to_detour_m = f64::INFINITY;
    for (idx, stop) in cand.stops.iter().enumerate() {
        let d = haversine_m(veh.lat, veh.lon, stop.lat, stop.lon);
        if d < min_dist_to_detour_m {
            min_dist_to_detour_m = d;
        }
        if d <= DETOUR_STOP_RADIUS_M && nearest_detour.map(|(_, bd)| d < bd).unwrap_or(true) {
            nearest_detour = Some((idx, d));
        }
    }

    let hit_omitted = cand.omitted_stops.iter().any(|os| {
        let d = haversine_m(veh.lat, veh.lon, os.lat, os.lon);
        d <= OMITTED_STOP_RADIUS_M
    });

    let is_new = !cand.vehicle_progress.contains_key(&veh.vehicle_id);
    let prog = cand
        .vehicle_progress
        .entry(veh.vehicle_id.clone())
        .or_insert_with(|| VehicleProgress::new(now_ms, veh.lat, veh.lon));
    prog.last_seen_ms = now_ms;

    // Resetujemy sledzenie gdy pojazd oddali sie od korytarza (> 700 m) lub stoi bez postepu (> 4 min).
    let mut just_reset = false;
    if prog.started_from_ms.is_some() {
        if min_dist_to_detour_m > MAX_CORRIDOR_DEVIATION_M
            || now_ms - prog.last_progress_ms > MAX_NO_PROGRESS_MS
        {
            prog.reset_detour_run();
            just_reset = true;
        }
    }

    let moved_m = haversine_m(prog.last_lat, prog.last_lon, veh.lat, veh.lon);
    if moved_m >= TRACK_MIN_STEP_M {
        prog.last_progress_ms = now_ms;
        prog.last_lat = veh.lat;
        prog.last_lon = veh.lon;
    }

    if hit_omitted {
        prog.hit_omitted_in_run = true;
    }

    if let Some((idx, dist_m)) = nearest_detour {
        if idx == 0 {
            prog.reset_detour_run();
            prog.started_from_ms = Some(now_ms);
            prog.hit_normal_from_ms = Some(now_ms);
            prog.last_progress_ms = now_ms;
            prog.last_lat = veh.lat;
            prog.last_lon = veh.lon;
            append_track_point(&mut prog.track, veh.lat, veh.lon);
        } else if idx < last_idx {
            // Wsteczne datowanie tylko dla pierwszego przystanku po from_stop (idx == 1),
            // gdy pojazd jest nowym wpisem albo realnie sie porusza (nie po resecie postoju).
            if !just_reset
                && prog.started_from_ms.is_none()
                && idx == 1
                && dist_m <= DETOUR_STOP_RADIUS_M
                && (is_new || moved_m >= TRACK_MIN_STEP_M)
            {
                let backdated = now_ms - (cand.stops[idx].base_offset_sec as i64) * 1000;
                prog.started_from_ms = Some(backdated);
                prog.last_progress_ms = now_ms;
                prog.last_lat = veh.lat;
                prog.last_lon = veh.lon;
            }
            if let Some(start_ms) = prog.started_from_ms {
                append_track_point(&mut prog.track, veh.lat, veh.lon);
                if idx > prog.max_detour_idx {
                    prog.last_progress_ms = now_ms;
                    prog.last_lat = veh.lat;
                    prog.last_lon = veh.lon;
                }
                if idx >= prog.max_detour_idx {
                    prog.max_detour_idx = idx;
                    prog.hit_inner_indices.insert(idx);
                    let elapsed = ((now_ms - start_ms) / 1000) as i32;
                    let base = cand.stops[idx].base_offset_sec.max(30);
                    if is_valid_stop_offset(elapsed, base) {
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
            let confirmed_normal = prog.hit_normal_from_ms.is_some()
                && prog.hit_omitted_in_run
                && prog.hit_inner_indices.is_empty();

            let start_ms_opt = prog.started_from_ms;
            let offsets_clone = prog.hit_offsets_sec.clone();
            if confirmed_detour {
                append_track_point(&mut prog.track, veh.lat, veh.lon);
            }
            let simplified_track = if confirmed_detour {
                simplify_and_round_track(&prog.track, TRACK_DP_TOLERANCE_M, TRACK_MAX_EXPORT_POINTS)
            } else {
                Vec::new()
            };

            prog.reset_detour_run();

            if confirmed_detour {
                let base_total = cand.stops[last_idx].base_offset_sec.max(60);
                let total_sec = start_ms_opt
                    .map(|s| ((now_ms - s) / 1000) as i32)
                    .filter(|&s| is_valid_total_duration(s, base_total));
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
                        track: simplified_track,
                    },
                    now_ms,
                );
            } else if confirmed_normal {
                record_normal_pass(cand, &veh.vehicle_id, now_ms);
            }
        }
    } else if prog.started_from_ms.is_some() {
        append_track_point(&mut prog.track, veh.lat, veh.lon);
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
        .or_insert_with(|| VehicleProgress::new(now_ms, veh.lat, veh.lon));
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
        // Jesli pojazd po 90+ s od skroconego kranca ruszyl z powrotem (poza omitted),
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
                    track: Vec::new(),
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
                        track: Vec::new(),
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
    active_line_hours: Option<&HashMap<String, (i32, i32)>>,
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
    // Jesli graf GTFS zawiera aktywne dzis godziny, nie zglaszamy `cancelled`
    // dla linii niekursujacych dzis (np. swieto) ani poza ich oknem kursowania.
    if let Some(hours_map) = active_line_hours {
        let Some(&(first_sec, last_sec)) = hours_map.get(&cand.line_norm) else {
            return;
        };
        let now_sec = warsaw_sec_of_day(now_ms);
        let start_ok = first_sec + CANCELLED_HOURS_MARGIN_SEC;
        let end_ok = last_sec - CANCELLED_HOURS_MARGIN_SEC;
        if end_ok <= start_ok {
            return;
        }
        let in_window = (now_sec >= start_ok && now_sec <= end_ok)
            || (last_sec > 86_400 && now_sec + 86_400 >= start_ok && now_sec + 86_400 <= end_ok);
        if !in_window {
            return;
        }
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

fn observe_temporary_line_vehicle(
    tl: &mut TemporaryLineCandidate,
    graph_opt: Option<&CityGtfsGraph>,
    veh: &VehicleSnapshot,
    now_ms: i64,
) {
    // Gdy `via` nie dopasowalo sie do GTFS, probujemy odkryc trase z GPS.
    if tl.stops.len() < 2 {
        if let Some(graph) = graph_opt {
            if let Some((sidx, _)) = find_nearest_graph_stop(graph, veh.lat, veh.lon, DETOUR_STOP_RADIUS_M) {
                let seq = tl.discovery_stops.entry(veh.vehicle_id.clone()).or_default();
                let same_as_last = seq
                    .last()
                    .map(|&(prev, _)| graph.stops[prev].norm == graph.stops[sidx].norm)
                    .unwrap_or(false);
                if !same_as_last {
                    seq.push((sidx, warsaw_sec_of_day(now_ms)));
                }
                if seq.len() >= 3 {
                    let mut planned = Vec::with_capacity(seq.len());
                    let mut acc = 0;
                    for (i, &(idx, _)) in seq.iter().enumerate() {
                        let s = &graph.stops[idx];
                        if i > 0 {
                            let prev = &graph.stops[seq[i - 1].0];
                            let d = haversine_m(prev.lat, prev.lon, s.lat, s.lon);
                            acc += ((d / 5.5).round() as i32 + 25).clamp(30, 1200);
                        }
                        planned.push(PlannedStop {
                            stop_id: s.stop_id.clone(),
                            name: s.name.clone(),
                            lat: s.lat,
                            lon: s.lon,
                            base_offset_sec: acc,
                            estimated_offset_sec: acc,
                            is_temporary: true,
                        });
                    }
                    tl.direction = planned.last().map(|s| s.name.clone());
                    tl.stops = planned;
                    tl.discovery_stops.clear();
                }
            }
        }
        return;
    }

    let last_idx = tl.stops.len() - 1;
    let mut nearest: Option<(usize, f64)> = None;
    let mut min_dist_m = f64::INFINITY;
    for (idx, stop) in tl.stops.iter().enumerate() {
        let d = haversine_m(veh.lat, veh.lon, stop.lat, stop.lon);
        if d < min_dist_m {
            min_dist_m = d;
        }
        if d <= DETOUR_STOP_RADIUS_M && nearest.map(|(_, bd)| d < bd).unwrap_or(true) {
            nearest = Some((idx, d));
        }
    }

    let prog = tl
        .vehicle_progress
        .entry(veh.vehicle_id.clone())
        .or_insert_with(|| VehicleProgress::new(now_ms, veh.lat, veh.lon));
    prog.last_seen_ms = now_ms;

    if prog.started_from_ms.is_some()
        && (min_dist_m > MAX_CORRIDOR_DEVIATION_M
            || now_ms - prog.last_progress_ms > MAX_NO_PROGRESS_MS)
    {
        prog.reset_detour_run();
    }

    if haversine_m(prog.last_lat, prog.last_lon, veh.lat, veh.lon) >= TRACK_MIN_STEP_M {
        prog.last_progress_ms = now_ms;
        prog.last_lat = veh.lat;
        prog.last_lon = veh.lon;
    }

    let mut new_departure = false;
    if let Some((idx, _)) = nearest {
        if idx == 0 {
            if prog.started_from_ms.is_none() {
                new_departure = true;
            }
            prog.reset_detour_run();
            prog.started_from_ms = Some(now_ms);
            prog.last_progress_ms = now_ms;
            prog.last_lat = veh.lat;
            prog.last_lon = veh.lon;
            append_track_point(&mut prog.track, veh.lat, veh.lon);
        } else if idx < last_idx {
            if let Some(start_ms) = prog.started_from_ms {
                append_track_point(&mut prog.track, veh.lat, veh.lon);
                if idx > prog.max_detour_idx {
                    prog.last_progress_ms = now_ms;
                    prog.last_lat = veh.lat;
                    prog.last_lon = veh.lon;
                }
                if idx >= prog.max_detour_idx {
                    prog.max_detour_idx = idx;
                    prog.hit_inner_indices.insert(idx);
                    let elapsed = ((now_ms - start_ms) / 1000) as i32;
                    let base = tl.stops[idx].base_offset_sec.max(30);
                    if is_valid_stop_offset(elapsed, base) {
                        prog.hit_offsets_sec.entry(idx).or_insert(elapsed);
                    }
                }
            }
        } else if idx == last_idx {
            let min_inner = if tl.stops.len() >= 3 { 1 } else { 0 };
            let confirmed = prog.started_from_ms.is_some()
                && prog.hit_inner_indices.len() >= min_inner;
            let start_ms_opt = prog.started_from_ms;
            let offsets_clone = prog.hit_offsets_sec.clone();
            if confirmed {
                append_track_point(&mut prog.track, veh.lat, veh.lon);
            }
            let track = if confirmed {
                simplify_and_round_track(&prog.track, TRACK_DP_TOLERANCE_M, TRACK_MAX_EXPORT_POINTS)
            } else {
                Vec::new()
            };
            prog.reset_detour_run();

            if confirmed {
                let base_total = tl.stops[last_idx].base_offset_sec.max(60);
                let total_sec = start_ms_opt
                    .map(|s| ((now_ms - s) / 1000) as i32)
                    .filter(|&s| is_valid_total_duration(s, base_total));
                let mut obs = offsets_clone;
                if let Some(tot) = total_sec {
                    obs.insert(last_idx, tot);
                }
                let recently = tl.confirmed_passes.iter().any(|p| {
                    p.vehicle_id == veh.vehicle_id
                        && (now_ms - p.completed_at_ms).abs() < SAME_VEHICLE_COOLDOWN_MS
                });
                if !recently {
                    tl.confirmed_passes.push(ConfirmedPass {
                        vehicle_id: veh.vehicle_id.clone(),
                        completed_at_ms: now_ms,
                        observed_offsets: obs,
                        total_duration_sec: total_sec,
                        track,
                    });
                    tl.last_confirmed_ms = Some(now_ms);
                    tl.recompute_timings();
                    if tl.confirmed_passes.len() as u32 >= MIN_DETOUR_CONFIRMATIONS
                        && tl.verified_at_ms.is_none()
                    {
                        tl.verified_at_ms = Some(now_ms);
                    }
                }
            }
        }
    } else if prog.started_from_ms.is_some() {
        append_track_point(&mut prog.track, veh.lat, veh.lon);
    }

    if new_departure {
        let dup = tl.departures.iter().any(|(vid, ts, _)| {
            vid == &veh.vehicle_id && (now_ms - *ts).abs() < 15 * 60 * 1000
        });
        if !dup {
            tl.departures
                .push((veh.vehicle_id.clone(), now_ms, warsaw_sec_of_day(now_ms)));
        }
    }
}

fn observe_autonomous_gps_detours(
    city: &str,
    graph: &CityGtfsGraph,
    state: &mut CityDetourState,
    by_line: &HashMap<String, Vec<&VehicleSnapshot>>,
    now_ms: i64,
) {
    // Czyszczenie przeterminowanych trackerow i kandydatow.
    state
        .gps_trackers
        .retain(|_, tr| now_ms - tr.last_seen_ms <= MAX_TRACK_IDLE_MS);
    let mut expired_ids = Vec::new();
    for (id, cand) in &mut state.gps_candidates {
        cand.prune_stale(now_ms);
        if cand.normal_passes.len() >= NORMAL_PASSES_TO_REVOKE as usize
            || (cand.confirmed_passes.is_empty() && cand.verified_at_ms.is_none())
        {
            expired_ids.push(id.clone());
        }
    }
    for id in expired_ids {
        state.gps_candidates.remove(&id);
    }

    for (line_norm, vehicles) in by_line {
        let Some(patterns) = graph.line_patterns.get(line_norm) else {
            continue;
        };
        if patterns.is_empty() {
            continue;
        }

        for veh in vehicles {
            if !veh.lat.is_finite() || !veh.lon.is_finite() {
                continue;
            }
            let key = (line_norm.clone(), veh.vehicle_id.clone());

            // Najpierw sprawdzamy istniejacych autonomicznych kandydatow pod katem powrotu na stara trase.
            for cand in state.gps_candidates.values_mut() {
                if cand.line_norm == *line_norm {
                    observe_detour_vehicle(cand, veh, now_ms);
                }
            }

            let Some(tracker) = state.gps_trackers.get_mut(&key) else {
                // Szukamy przystanku kotwicy `A` na dowolnym wzorcu tej linii.
                if let Some((pat_idx, pos)) =
                    find_anchor_on_line_patterns(graph, patterns, veh.lat, veh.lon)
                {
                    let mut track = Vec::new();
                    append_track_point(&mut track, veh.lat, veh.lon);
                    state.gps_trackers.insert(
                        key,
                        GpsPatternTracker {
                            pat_idx,
                            anchor_from_pos: pos,
                            anchor_from_ms: now_ms,
                            off_route_stops: Vec::new(),
                            hit_omitted: false,
                            last_seen_ms: now_ms,
                            last_progress_ms: now_ms,
                            last_lat: veh.lat,
                            last_lon: veh.lon,
                            track,
                        },
                    );
                }
                continue;
            };

            tracker.last_seen_ms = now_ms;
            let pat = &patterns[tracker.pat_idx];
            if now_ms - tracker.last_progress_ms > MAX_NO_PROGRESS_MS {
                state.gps_trackers.remove(&key);
                continue;
            }
            if haversine_m(tracker.last_lat, tracker.last_lon, veh.lat, veh.lon) >= TRACK_MIN_STEP_M
            {
                tracker.last_progress_ms = now_ms;
                tracker.last_lat = veh.lat;
                tracker.last_lon = veh.lon;
                append_track_point(&mut tracker.track, veh.lat, veh.lon);
            }

            // Czy pojazd jest na przystanku swojego wzorca `pat`?
            let on_pat = find_nearest_pos_on_pattern(graph, pat, veh.lat, veh.lon, DETOUR_STOP_RADIUS_M);
            if let Some((pos, _)) = on_pat {
                if pos == tracker.anchor_from_pos {
                    tracker.anchor_from_ms = now_ms;
                    tracker.off_route_stops.clear();
                    tracker.hit_omitted = false;
                    tracker.track.clear();
                    append_track_point(&mut tracker.track, veh.lat, veh.lon);
                    continue;
                }
                if pos > tracker.anchor_from_pos {
                    if tracker.off_route_stops.len() >= 2
                        && pos > tracker.anchor_from_pos + 1
                        && !tracker.hit_omitted
                    {
                        // Wykryto autonomiczny objazd A -> (>=2 off-route) -> B bez przystankow posrednich.
                        append_track_point(&mut tracker.track, veh.lat, veh.lon);
                        let simplified = simplify_and_round_track(
                            &tracker.track,
                            TRACK_DP_TOLERANCE_M,
                            TRACK_MAX_EXPORT_POINTS,
                        );
                        let from_idx = pat.stops[tracker.anchor_from_pos];
                        let to_idx = pat.stops[pos];
                        let from_stop = &graph.stops[from_idx];
                        let to_stop = &graph.stops[to_idx];
                        let cand_id = format!(
                            "gps-detour:{city}:{line_norm}:{}:{}",
                            from_stop.stop_id, to_stop.stop_id
                        );
                        let total_sec = ((now_ms - tracker.anchor_from_ms) / 1000) as i32;
                        let off_stops_snapshot = tracker.off_route_stops.clone();
                        let from_pos = tracker.anchor_from_pos;
                        let to_pos = pos;

                        // Przesuwamy kotwice na B na wypadek kolejnego objazdu.
                        tracker.anchor_from_pos = pos;
                        tracker.anchor_from_ms = now_ms;
                        tracker.off_route_stops.clear();
                        tracker.hit_omitted = false;
                        tracker.track.clear();
                        append_track_point(&mut tracker.track, veh.lat, veh.lon);

                        // Jesli istnieje juz aktywny kandydat z `disruptions.json`, nie tworzymy duplikatu.
                        let cand = state
                            .gps_candidates
                            .entry(cand_id.clone())
                            .or_insert_with(|| {
                                build_autonomous_gps_candidate(
                                    graph,
                                    pat,
                                    cand_id.clone(),
                                    &veh.line,
                                    line_norm,
                                    from_pos,
                                    to_pos,
                                    &off_stops_snapshot,
                                    total_sec,
                                )
                            });
                        if has_overlapping_disruption(&state.candidates, cand) {
                            state.gps_candidates.remove(&cand_id);
                            continue;
                        }
                        let base_total = cand
                            .stops
                            .last()
                            .map(|s| s.base_offset_sec.max(60))
                            .unwrap_or(180);
                        let valid_total = is_valid_total_duration(total_sec, base_total)
                            .then_some(total_sec);
                        let mut obs = HashMap::new();
                        for (i, &(_, off_s)) in off_stops_snapshot.iter().enumerate() {
                            let idx = i + 1;
                            if idx < cand.stops.len() {
                                let base = cand.stops[idx].base_offset_sec.max(30);
                                if is_valid_stop_offset(off_s, base) {
                                    obs.insert(idx, off_s);
                                }
                            }
                        }
                        if let Some(tot) = valid_total {
                            obs.insert(cand.stops.len() - 1, tot);
                        }
                        record_confirmed_pass(
                            cand,
                            ConfirmedPass {
                                vehicle_id: veh.vehicle_id.clone(),
                                completed_at_ms: now_ms,
                                observed_offsets: obs,
                                total_duration_sec: valid_total,
                                track: simplified,
                            },
                            now_ms,
                        );
                    } else {
                        // Pojazd przeszedl po bazowym odcinku (nie zboczyl).
                        if !tracker.off_route_stops.is_empty() {
                            tracker.hit_omitted = true;
                        }
                        tracker.anchor_from_pos = pos;
                        tracker.anchor_from_ms = now_ms;
                        tracker.off_route_stops.clear();
                        tracker.hit_omitted = false;
                        tracker.track.clear();
                        append_track_point(&mut tracker.track, veh.lat, veh.lon);
                    }
                    continue;
                }
            }

            // Sprawdzamy, czy pojazd mija przystanek spoza swojej trasy (> 140 m od `pat`).
            if let Some((sidx, _)) =
                find_nearest_graph_stop(graph, veh.lat, veh.lon, DETOUR_STOP_RADIUS_M)
            {
                let stop = &graph.stops[sidx];
                let min_dist_to_pat = pat
                    .stops
                    .iter()
                    .map(|&pidx| {
                        haversine_m(
                            stop.lat,
                            stop.lon,
                            graph.stops[pidx].lat,
                            graph.stops[pidx].lon,
                        )
                    })
                    .fold(f64::INFINITY, f64::min);
                if min_dist_to_pat > OFF_ROUTE_MIN_DIST_M {
                    let from_norm = &graph.stops[pat.stops[tracker.anchor_from_pos]].norm;
                    let already_last = tracker
                        .off_route_stops
                        .last()
                        .map(|&(prev, _)| graph.stops[prev].norm == stop.norm)
                        .unwrap_or(false);
                    if stop.norm != *from_norm && !already_last && tracker.off_route_stops.len() < 16
                    {
                        let elapsed = ((now_ms - tracker.anchor_from_ms) / 1000) as i32;
                        tracker.off_route_stops.push((sidx, elapsed.max(10)));
                        tracker.last_progress_ms = now_ms;
                        tracker.last_lat = veh.lat;
                        tracker.last_lon = veh.lon;
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn build_autonomous_gps_candidate(
    graph: &CityGtfsGraph,
    pat: &LinePattern,
    cand_id: String,
    line: &str,
    line_norm: &str,
    from_pos: usize,
    to_pos: usize,
    off_stops: &[(usize, i32)],
    first_total_sec: i32,
) -> DetourCandidate {
    let from_s = &graph.stops[pat.stops[from_pos]];
    let to_s = &graph.stops[pat.stops[to_pos]];
    let normal_duration_sec = (pat.cum_sec[to_pos] - pat.cum_sec[from_pos]).max(60);

    let mut stops = Vec::with_capacity(off_stops.len() + 2);
    stops.push(PlannedStop {
        stop_id: from_s.stop_id.clone(),
        name: from_s.name.clone(),
        lat: from_s.lat,
        lon: from_s.lon,
        base_offset_sec: 0,
        estimated_offset_sec: 0,
        is_temporary: false,
    });
    let mut prev_s = from_s;
    let mut acc_sec = 0;
    for &(sidx, off_s) in off_stops {
        let s = &graph.stops[sidx];
        let geo_step = ((haversine_m(prev_s.lat, prev_s.lon, s.lat, s.lon) / 5.5).round() as i32
            + 20)
            .clamp(30, 900);
        let base_off = if off_s > acc_sec + 15 && off_s < 3600 {
            off_s
        } else {
            acc_sec + geo_step
        };
        acc_sec = base_off;
        stops.push(PlannedStop {
            stop_id: s.stop_id.clone(),
            name: s.name.clone(),
            lat: s.lat,
            lon: s.lon,
            base_offset_sec: base_off,
            estimated_offset_sec: base_off,
            is_temporary: true,
        });
        prev_s = s;
    }
    let last_geo_step = ((haversine_m(prev_s.lat, prev_s.lon, to_s.lat, to_s.lon) / 5.5).round()
        as i32
        + 20)
        .clamp(30, 900);
    let detour_duration_sec = if first_total_sec > acc_sec + 15 && first_total_sec < 3600 {
        first_total_sec
    } else {
        acc_sec + last_geo_step
    };
    stops.push(PlannedStop {
        stop_id: to_s.stop_id.clone(),
        name: to_s.name.clone(),
        lat: to_s.lat,
        lon: to_s.lon,
        base_offset_sec: detour_duration_sec,
        estimated_offset_sec: detour_duration_sec,
        is_temporary: false,
    });

    let omitted_stops: Vec<OmittedStopPoint> = pat.stops[from_pos + 1..to_pos]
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

    DetourCandidate {
        id: cand_id.clone(),
        alert_id: cand_id,
        headline: format!(
            "Wykryty objazd linii {line} ({} -> {})",
            from_s.name, to_s.name
        ),
        line: line.to_string(),
        line_norm: line_norm.to_string(),
        mode: pat.mode.clone(),
        direction: if pat.headsign.is_empty() {
            None
        } else {
            Some(pat.headsign.clone())
        },
        change: "detour".to_string(),
        source: "gps_detected".to_string(),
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
        stops,
        omitted_stops,
        normal_duration_sec,
        detour_duration_sec,
        valid_from_ms: None,
        valid_until_ms: None,
        hours: Vec::new(),
        confirmed_passes: Vec::new(),
        normal_passes: Vec::new(),
        verified_at_ms: None,
        last_confirmed_ms: None,
        backtest_errors_sec: Vec::new(),
        mae_sec: None,
        empty_line_checks_ms: Vec::new(),
        vehicle_progress: HashMap::new(),
    }
}

fn has_overlapping_disruption(candidates: &[DetourCandidate], gps_cand: &DetourCandidate) -> bool {
    let g_from = gps_cand.from_stop.as_ref().map(|s| s.stop_id.as_str());
    let g_to = gps_cand.to_stop.as_ref().map(|s| s.stop_id.as_str());
    candidates.iter().any(|c| {
        if c.line_norm != gps_cand.line_norm || c.change != "detour" {
            return false;
        }
        let c_from = c.from_stop.as_ref().map(|s| s.stop_id.as_str());
        let c_to = c.to_stop.as_ref().map(|s| s.stop_id.as_str());
        c_from == g_from && c_to == g_to
    })
}

fn find_anchor_on_line_patterns(
    graph: &CityGtfsGraph,
    patterns: &[LinePattern],
    lat: f64,
    lon: f64,
) -> Option<(usize, usize)> {
    let mut best: Option<(usize, usize, f64)> = None;
    for (pat_idx, pat) in patterns.iter().enumerate() {
        if pat.stops.len() < 3 {
            continue;
        }
        if let Some((pos, dist)) =
            find_nearest_pos_on_pattern(graph, pat, lat, lon, DETOUR_STOP_RADIUS_M)
        {
            if pos + 2 < pat.stops.len() && best.map(|(_, _, bd)| dist < bd).unwrap_or(true) {
                best = Some((pat_idx, pos, dist));
            }
        }
    }
    best.map(|(pat_idx, pos, _)| (pat_idx, pos))
}

fn find_nearest_pos_on_pattern(
    graph: &CityGtfsGraph,
    pat: &LinePattern,
    lat: f64,
    lon: f64,
    max_dist_m: f64,
) -> Option<(usize, f64)> {
    let mut best: Option<(usize, f64)> = None;
    for (pos, &sidx) in pat.stops.iter().enumerate() {
        let s = &graph.stops[sidx];
        let d = haversine_m(lat, lon, s.lat, s.lon);
        if d <= max_dist_m && best.map(|(_, bd)| d < bd).unwrap_or(true) {
            best = Some((pos, d));
        }
    }
    best
}

fn find_nearest_graph_stop(
    graph: &CityGtfsGraph,
    lat: f64,
    lon: f64,
    max_dist_m: f64,
) -> Option<(usize, f64)> {
    let mut best: Option<(usize, f64)> = None;
    for (idx, s) in graph.stops.iter().enumerate() {
        let d = haversine_m(lat, lon, s.lat, s.lon);
        if d <= max_dist_m && best.map(|(_, bd)| d < bd).unwrap_or(true) {
            best = Some((idx, d));
        }
    }
    best
}

fn record_confirmed_pass(cand: &mut DetourCandidate, mut pass: ConfirmedPass, now_ms: i64) {
    let recently_recorded = cand.confirmed_passes.iter().any(|p| {
        p.vehicle_id == pass.vehicle_id
            && (now_ms - p.completed_at_ms).abs() < SAME_VEHICLE_COOLDOWN_MS
    });
    if recently_recorded {
        return;
    }

    // Odfiltrowujemy outliery czasowe zanim aktualny pomiar trafi do historii i backtestu.
    if cand.change == "detour" && cand.stops.len() >= 2 {
        filter_pass_timings(&cand.stops, &mut pass);

        // Gdy objazd jest juz zweryfikowany, najpierw mierzymy blad backtestu przed przekalibrowaniem.
        if cand.verified_at_ms.is_some() {
            if let Some(measured) = pass.total_duration_sec {
                let err = (measured - cand.detour_duration_sec).abs();
                cand.backtest_errors_sec.push(err);
                if cand.backtest_errors_sec.len() > MAX_BACKTEST_ERRORS {
                    let drop_count = cand.backtest_errors_sec.len() - MAX_BACKTEST_ERRORS;
                    cand.backtest_errors_sec.drain(0..drop_count);
                }
                let sum: i64 = cand.backtest_errors_sec.iter().map(|&e| e as i64).sum();
                cand.mae_sec = Some((sum / cand.backtest_errors_sec.len() as i64) as i32);
            }
        }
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
            source = %cand.source,
            confirmations = cand.confirmed_passes.len(),
            detour_sec = cand.detour_duration_sec,
            normal_sec = cand.normal_duration_sec,
            "Zweryfikowano objazd przez live GPS (>= 3 przejazdy)"
        );
    }
}

fn filter_pass_timings(stops: &[PlannedStop], pass: &mut ConfirmedPass) {
    let last_idx = stops.len() - 1;
    let base_total = stops[last_idx].base_offset_sec.max(60);
    if let Some(tot) = pass.total_duration_sec {
        if !is_valid_total_duration(tot, base_total) {
            pass.total_duration_sec = None;
            pass.observed_offsets.remove(&last_idx);
        }
    }
    pass.observed_offsets.retain(|&idx, &mut val| {
        if idx == 0 || idx > last_idx {
            return false;
        }
        if idx == last_idx {
            is_valid_total_duration(val, base_total)
        } else {
            let base = stops[idx].base_offset_sec.max(30);
            is_valid_stop_offset(val, base)
        }
    });
}

fn is_valid_total_duration(sec: i32, base_total_sec: i32) -> bool {
    let base = base_total_sec.max(60) as f64;
    let min_sec = (base * 0.35).round().max(30.0) as i32;
    let max_sec = (base * 2.5).round().max(base + 900.0) as i32;
    sec >= min_sec && sec <= max_sec
}

fn is_valid_stop_offset(sec: i32, base_offset_sec: i32) -> bool {
    let base = base_offset_sec.max(30) as f64;
    let min_sec = (base * 0.3).round().max(1.0) as i32;
    let max_sec = (base * 2.5).round().max(base + 600.0) as i32;
    sec >= min_sec && sec <= max_sec
}

fn compute_confidence(mae_sec: Option<i32>) -> f32 {
    let Some(mae) = mae_sec else {
        return 1.0;
    };
    if mae <= 90 {
        1.0
    } else if mae <= MAE_REVOCATION_THRESHOLD_SEC {
        1.0 - ((mae - 90) as f32 / 90.0) * 0.6
    } else {
        (0.29 - ((mae - MAE_REVOCATION_THRESHOLD_SEC) as f32 / 600.0) * 0.2).clamp(0.05, 0.29)
    }
}

fn append_track_point(track: &mut Vec<[f64; 2]>, lat: f64, lon: f64) {
    if !lat.is_finite() || !lon.is_finite() || track.len() >= TRACK_MAX_RAW_POINTS {
        return;
    }
    if let Some(&last) = track.last() {
        if haversine_m(last[0], last[1], lat, lon) < TRACK_MIN_STEP_M {
            return;
        }
    }
    track.push([lat, lon]);
}

/// Upraszcza slad Douglas-Peuckerem, przycina do max_points i zaokragla do 5 miejsc.
fn simplify_and_round_track(
    points: &[[f64; 2]],
    tolerance_m: f64,
    max_points: usize,
) -> Vec<[f64; 2]> {
    if points.len() <= 2 {
        return points
            .iter()
            .map(|p| [round_coord(p[0]), round_coord(p[1])])
            .collect();
    }
    let mut keep = vec![false; points.len()];
    keep[0] = true;
    keep[points.len() - 1] = true;
    douglas_peucker_mark(points, 0, points.len() - 1, tolerance_m, &mut keep);

    let mut simplified: Vec<[f64; 2]> = points
        .iter()
        .enumerate()
        .filter(|(i, _)| keep[*i])
        .map(|(_, p)| [round_coord(p[0]), round_coord(p[1])])
        .collect();

    if simplified.len() > max_points && max_points >= 2 {
        let mut thinned = Vec::with_capacity(max_points);
        let last = simplified.len() - 1;
        for i in 0..max_points {
            let idx = (i * last + (max_points - 1) / 2) / (max_points - 1);
            thinned.push(simplified[idx.min(last)]);
        }
        simplified = thinned;
    }
    simplified
}

fn douglas_peucker_mark(
    points: &[[f64; 2]],
    start: usize,
    end: usize,
    tolerance_m: f64,
    keep: &mut [bool],
) {
    if end <= start + 1 {
        return;
    }
    let mut max_dist = 0.0;
    let mut max_idx = start;
    for i in (start + 1)..end {
        let d = point_to_segment_dist_m(points[i], points[start], points[end]);
        if d > max_dist {
            max_dist = d;
            max_idx = i;
        }
    }
    if max_dist > tolerance_m && max_idx > start && max_idx < end {
        keep[max_idx] = true;
        douglas_peucker_mark(points, start, max_idx, tolerance_m, keep);
        douglas_peucker_mark(points, max_idx, end, tolerance_m, keep);
    }
}

fn point_to_segment_dist_m(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let ref_lat = ((a[0] + b[0] + p[0]) / 3.0).to_radians();
    let m_per_lat = 111_320.0;
    let m_per_lon = 111_320.0 * ref_lat.cos();

    let px = (p[1] - a[1]) * m_per_lon;
    let py = (p[0] - a[0]) * m_per_lat;
    let bx = (b[1] - a[1]) * m_per_lon;
    let by = (b[0] - a[0]) * m_per_lat;

    let seg_len_sq = bx * bx + by * by;
    if seg_len_sq < 1e-6 {
        return (px * px + py * py).sqrt();
    }
    let t = ((px * bx + py * by) / seg_len_sq).clamp(0.0, 1.0);
    let dx = px - t * bx;
    let dy = py - t * by;
    (dx * dx + dy * dy).sqrt()
}

fn symmetric_track_distance_m(a: &[[f64; 2]], b: &[[f64; 2]]) -> f64 {
    let avg_one_way = |src: &[[f64; 2]], dst: &[[f64; 2]]| -> f64 {
        let sum: f64 = src
            .iter()
            .map(|p| {
                dst.iter()
                    .map(|q| haversine_m(p[0], p[1], q[0], q[1]))
                    .fold(f64::INFINITY, f64::min)
            })
            .sum();
        sum / src.len() as f64
    };
    (avg_one_way(a, b) + avg_one_way(b, a)) * 0.5
}

fn select_medoid_track(tracks: &[&[[f64; 2]]]) -> Vec<[f64; 2]> {
    if tracks.is_empty() {
        return Vec::new();
    }
    if tracks.len() == 1 {
        return tracks[0].to_vec();
    }
    let mut best_idx = 0;
    let mut best_avg = f64::INFINITY;
    for i in 0..tracks.len() {
        let mut total = 0.0;
        for j in 0..tracks.len() {
            if i == j {
                continue;
            }
            total += symmetric_track_distance_m(tracks[i], tracks[j]);
        }
        let avg = total / (tracks.len() - 1) as f64;
        if avg < best_avg {
            best_avg = avg;
            best_idx = i;
        }
    }
    tracks[best_idx].to_vec()
}

fn warsaw_date_and_weekday(now_ms: i64) -> (String, Weekday) {
    let ts = jiff::Timestamp::from_millisecond(now_ms).unwrap_or_else(|_| jiff::Timestamp::now());
    let dt = ts
        .in_tz("Europe/Warsaw")
        .unwrap_or_else(|_| ts.to_zoned_datetime(jiff::tz::TimeZone::UTC));
    let date = dt.date();
    let yyyymmdd = format!("{:04}{:02}{:02}", date.year(), date.month(), date.day());
    (yyyymmdd, date.weekday())
}

fn warsaw_sec_of_day(now_ms: i64) -> i32 {
    let ts = jiff::Timestamp::from_millisecond(now_ms).unwrap_or_else(|_| jiff::Timestamp::now());
    let dt = ts
        .in_tz("Europe/Warsaw")
        .unwrap_or_else(|_| ts.to_zoned_datetime(jiff::tz::TimeZone::UTC));
    let t = dt.time();
    (t.hour() as i32) * 3600 + (t.minute() as i32) * 60 + (t.second() as i32)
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
        let mut line_modes = HashMap::new();
        line_modes.insert("3".to_string(), "tram".to_string());
        CityGtfsGraph {
            stops,
            by_norm,
            edges_tram,
            edges_bus: vec![Vec::new(); 6],
            line_patterns,
            line_modes,
            active_line_hours: HashMap::new(),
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

    fn sample_detour_feed(id: &str) -> DisruptionsFeed {
        DisruptionsFeed {
            alerts: vec![DisruptionAlertRaw {
                id: id.to_string(),
                headline: "Objazd linii 3 przez Plac Teatralny".to_string(),
                is_resolved: false,
                is_transit_alert: Some(true),
                already_in_gtfs: false,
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
                temporary_lines: Vec::new(),
            }],
        }
    }

    #[test]
    fn detour_requires_three_independent_passes_and_revokes_on_normal() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-test.db"));
        engine.set_city_graph("wroclaw", sample_graph());

        let feed = sample_detour_feed("alert-1");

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
        assert_eq!(verified[0].source, "disruption");
        assert!(!verified[0].geometry.is_empty());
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
                already_in_gtfs: false,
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
                temporary_lines: Vec::new(),
            }],
        };
        let count = engine.apply_disruptions_feed("wroclaw", &feed, "e2".to_string(), 1_700_000_000_000);
        assert_eq!(count, 1);
    }

    #[test]
    fn outlier_duration_is_rejected_and_does_not_corrupt_detour_time() {
        // Scenariusz z produkcji (Wroclaw 114): baza 180 s, 2 normalne przejazdy ~360 s
        // oraz 1 przejazd z postojem 5060 s. Outlier musi zostac odrzucony.
        let mut graph = sample_graph();
        graph.edges_tram[0] = vec![(1, 60), (4, 60)];
        graph.edges_tram[4] = vec![(5, 60)];
        graph.edges_tram[5] = vec![(3, 60)];
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-outlier.db"));
        engine.set_city_graph("wroclaw", graph);

        let t0 = 1_700_000_000_000_i64;
        assert_eq!(
            engine.apply_disruptions_feed("wroclaw", &sample_detour_feed("a-114"), "e".to_string(), t0),
            1
        );

        let state_lock = engine.states.get("wroclaw").unwrap();
        let mut state = state_lock.write().unwrap();
        let cand = &mut state.candidates[0];
        assert_eq!(cand.stops.last().unwrap().base_offset_sec, 180);

        // 2 normalne przejazdy po 360 s (posrednie: 120 s, 240 s).
        for (i, vid) in ["v1", "v2"].iter().enumerate() {
            let mut obs = HashMap::new();
            obs.insert(1, 120);
            obs.insert(2, 240);
            obs.insert(3, 360);
            record_confirmed_pass(
                cand,
                ConfirmedPass {
                    vehicle_id: (*vid).to_string(),
                    completed_at_ms: t0 + (i as i64) * 60_000,
                    observed_offsets: obs,
                    total_duration_sec: Some(360),
                    track: Vec::new(),
                },
                t0 + (i as i64) * 60_000,
            );
        }

        // 3. przejazd z postojem 5060 s (posrednie rowniez zafalszowane).
        let mut bad_obs = HashMap::new();
        bad_obs.insert(1, 1900);
        bad_obs.insert(2, 3600);
        bad_obs.insert(3, 5060);
        record_confirmed_pass(
            cand,
            ConfirmedPass {
                vehicle_id: "v3".to_string(),
                completed_at_ms: t0 + 180_000,
                observed_offsets: bad_obs,
                total_duration_sec: Some(5060),
                track: Vec::new(),
            },
            t0 + 180_000,
        );

        // Outlier 5060 s musi zostac wyciety z `confirmed_passes[2]`.
        assert_eq!(cand.confirmed_passes[2].total_duration_sec, None);
        assert!(cand.confirmed_passes[2].observed_offsets.is_empty());
        // `detour_duration_sec` opiera sie na 360 s i bazie 180 s (blended 315 s), daleko od 5060 s.
        assert!(cand.detour_duration_sec <= 400, "detour_duration_sec={}", cand.detour_duration_sec);
        assert!(cand.detour_duration_sec >= 280, "detour_duration_sec={}", cand.detour_duration_sec);
    }

    #[test]
    fn tracking_resets_after_stall_or_corridor_deviation() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-reset.db"));
        engine.set_city_graph("wroclaw", sample_graph());
        let t0 = 1_700_000_000_000_i64;
        engine.apply_disruptions_feed("wroclaw", &sample_detour_feed("a-rst"), "e".to_string(), t0);

        // Przypadek 1: postoj bez postepu > 4 min (250 s) resetuje sledzenie.
        engine.observe_vehicles("wroclaw", &[mk_veh("vs1", "3", 51.1090, 17.0280, t0)], t0);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs1", "3", 51.1060, 17.0295, t0 + 100_000)], t0 + 100_000);
        // Postoj > 240 s w tym samym miejscu.
        engine.observe_vehicles("wroclaw", &[mk_veh("vs1", "3", 51.1060, 17.0295, t0 + 360_000)], t0 + 360_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs1", "3", 51.1055, 17.0345, t0 + 460_000)], t0 + 460_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs1", "3", 51.1085, 17.0390, t0 + 560_000)], t0 + 560_000);

        // Przypadek 2: zjazd > 700 m poza korytarz resetuje sledzenie.
        let b2 = t0 + 600_000;
        engine.observe_vehicles("wroclaw", &[mk_veh("vs2", "3", 51.1090, 17.0280, b2)], b2);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs2", "3", 51.1060, 17.0295, b2 + 90_000)], b2 + 90_000);
        // ~1.5 km na polnoc od korytarza.
        engine.observe_vehicles("wroclaw", &[mk_veh("vs2", "3", 51.1230, 17.0295, b2 + 150_000)], b2 + 150_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs2", "3", 51.1055, 17.0345, b2 + 210_000)], b2 + 210_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs2", "3", 51.1085, 17.0390, b2 + 300_000)], b2 + 300_000);

        // Przypadek 3: wejscie bez from_stop od idx == 2 nie uruchamia wstecznego datowania.
        let b3 = t0 + 900_000;
        engine.observe_vehicles("wroclaw", &[mk_veh("vs3", "3", 51.1055, 17.0345, b3)], b3);
        engine.observe_vehicles("wroclaw", &[mk_veh("vs3", "3", 51.1085, 17.0390, b3 + 120_000)], b3 + 120_000);

        let status = engine.status_for_city("wroclaw", b3 + 150_000);
        assert_eq!(status.candidates[0].confirmations, 0);
        assert!(!status.candidates[0].verified);
    }

    #[test]
    fn cancelled_skips_already_in_gtfs_and_inactive_today_and_verifies_active() {
        // 2027-01-01 12:00:00 Europe/Warsaw (11:00 UTC) -> Nowy Rok, 43200 s doby.
        let t0 = "2027-01-01T11:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        let mut graph = sample_graph();
        // Dodajemy linie 4 (nieaktywna dzis) i 5 (aktywna 06:00-22:00).
        let pat_tpl = LinePattern {
            mode: "tram".to_string(),
            headsign: "Petla".to_string(),
            stops: vec![0, 1, 2, 3],
            cum_sec: vec![0, 80, 160, 240],
        };
        graph.line_patterns.insert("4".to_string(), vec![pat_tpl.clone()]);
        graph.line_patterns.insert("5".to_string(), vec![pat_tpl]);
        // Linia 3 i 5 sa aktywne dzis (06:00-22:00), linii 4 celowo brak.
        graph.active_line_hours.insert("3".to_string(), (6 * 3600, 22 * 3600));
        graph.active_line_hours.insert("5".to_string(), (6 * 3600, 22 * 3600));

        let engine = DetourEngine::new(Path::new("/tmp/kilometr-cancel.db"));
        engine.set_city_graph("wroclaw", graph);

        let feed = DisruptionsFeed {
            alerts: vec![
                // already_in_gtfs == true -> musi byc pominiete calkowicie.
                DisruptionAlertRaw {
                    id: "c-gtfs".to_string(),
                    headline: "Zawieszenie juz w GTFS".to_string(),
                    is_resolved: false,
                    is_transit_alert: Some(true),
                    already_in_gtfs: true,
                    valid_from: None,
                    valid_to: None,
                    line_changes: vec![LineChangeRaw {
                        line: "3".to_string(),
                        direction: None,
                        change: "cancelled".to_string(),
                        from_stop: None,
                        to_stop: None,
                        via: None,
                        omitted_stops: Vec::new(),
                        temporary_stops: Vec::new(),
                        hours: Vec::new(),
                    }],
                    temporary_lines: Vec::new(),
                },
                // Linia 4 nie ma aktywnych kursow dzis -> nie moze zostac zweryfikowana.
                DisruptionAlertRaw {
                    id: "c-holiday".to_string(),
                    headline: "Linia robocza 4".to_string(),
                    is_resolved: false,
                    is_transit_alert: Some(true),
                    already_in_gtfs: false,
                    valid_from: None,
                    valid_to: None,
                    line_changes: vec![LineChangeRaw {
                        line: "4".to_string(),
                        direction: None,
                        change: "cancelled".to_string(),
                        from_stop: None,
                        to_stop: None,
                        via: None,
                        omitted_stops: Vec::new(),
                        temporary_stops: Vec::new(),
                        hours: Vec::new(),
                    }],
                    temporary_lines: Vec::new(),
                },
                // Linia 5 jest aktywna dzis 06:00-22:00 i brak jej w GPS -> po 3 oknach zweryfikowana.
                DisruptionAlertRaw {
                    id: "c-active".to_string(),
                    headline: "Nieplanowane zawieszenie 5".to_string(),
                    is_resolved: false,
                    is_transit_alert: Some(true),
                    already_in_gtfs: false,
                    valid_from: None,
                    valid_to: None,
                    line_changes: vec![LineChangeRaw {
                        line: "5".to_string(),
                        direction: None,
                        change: "cancelled".to_string(),
                        from_stop: None,
                        to_stop: None,
                        via: None,
                        omitted_stops: Vec::new(),
                        temporary_stops: Vec::new(),
                        hours: Vec::new(),
                    }],
                    temporary_lines: Vec::new(),
                },
            ],
        };

        let count = engine.apply_disruptions_feed("wroclaw", &feed, "e".to_string(), t0);
        // Kandydat c-gtfs (already_in_gtfs: true) zostal calkowicie pominiety.
        assert_eq!(count, 2);

        // 12 aktywnych tramwajow innych linii (np. 10), 0 pojazdow linii 4 i 5.
        let other_trams: Vec<VehicleSnapshot> = (0..12)
            .map(|i| mk_veh(&format!("t{i}"), "10", 51.11 + i as f64 * 0.001, 17.03, t0))
            .collect();

        // 3 okna co 5 min (w ramach 06:00-22:00).
        for step in 0..3 {
            let ts = t0 + step * 5 * 60 * 1000;
            engine.observe_vehicles("wroclaw", &other_trams, ts);
        }

        let verified = engine.export_verified("wroclaw", t0 + 11 * 60 * 1000);
        assert_eq!(verified.len(), 1);
        assert_eq!(verified[0].line, "5");
        assert_eq!(verified[0].change, "cancelled");

        // Poza oknem kursowania (03:00 w nocy): linia 5 nie powinna dostawac nowych sprawdzen.
        let night_ts = "2027-01-01T02:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        let status_before = engine.status_for_city("wroclaw", t0 + 11 * 60 * 1000);
        let c5_before = status_before
            .candidates
            .iter()
            .find(|c| c.line == "5")
            .unwrap()
            .confirmations;
        engine.observe_vehicles("wroclaw", &other_trams, night_ts);
        let status_after = engine.status_for_city("wroclaw", t0 + 11 * 60 * 1000);
        let c5_after = status_after
            .candidates
            .iter()
            .find(|c| c.line == "5")
            .unwrap()
            .confirmations;
        assert_eq!(c5_before, c5_after);

        // Pojawienie sie 1 pojazdu linii 5 natychmiast cofa weryfikacje.
        let mut with_line_5 = other_trams.clone();
        with_line_5.push(mk_veh("live5", "5", 51.1090, 17.0280, t0 + 12 * 60 * 1000));
        engine.observe_vehicles("wroclaw", &with_line_5, t0 + 12 * 60 * 1000);
        assert!(engine.export_verified("wroclaw", t0 + 12 * 60 * 1000).is_empty());
    }

    #[test]
    fn mae_backtest_revokes_verified_detour_when_error_exceeds_threshold() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-mae.db"));
        engine.set_city_graph("wroclaw", sample_graph());
        let t0 = 1_700_000_000_000_i64;
        engine.apply_disruptions_feed("wroclaw", &sample_detour_feed("a-mae"), "e".to_string(), t0);

        let state_lock = engine.states.get("wroclaw").unwrap();
        let mut state = state_lock.write().unwrap();
        let cand = &mut state.candidates[0];
        let base_total = cand.stops.last().unwrap().base_offset_sec;

        // 3 normalne przejazdy z czasem rownym bazowemu (330 s) -> objazd zweryfikowany.
        for (i, vid) in ["v1", "v2", "v3"].iter().enumerate() {
            let mut obs = HashMap::new();
            obs.insert(3, base_total);
            record_confirmed_pass(
                cand,
                ConfirmedPass {
                    vehicle_id: (*vid).to_string(),
                    completed_at_ms: t0 + (i as i64) * 60_000,
                    observed_offsets: obs,
                    total_duration_sec: Some(base_total),
                    track: Vec::new(),
                },
                t0 + (i as i64) * 60_000,
            );
        }
        assert!(cand.is_verified(t0 + 200_000));
        assert_eq!(cand.mae_sec, None);

        // 3 kolejne przejazdy rozniace sie o +300 s od prognozy (630 s, wciaz w limicie outliera <= 1230 s).
        for (i, vid) in ["v4", "v5", "v6"].iter().enumerate() {
            let measured = cand.detour_duration_sec + 300;
            let mut obs = HashMap::new();
            obs.insert(3, measured);
            record_confirmed_pass(
                cand,
                ConfirmedPass {
                    vehicle_id: (*vid).to_string(),
                    completed_at_ms: t0 + 300_000 + (i as i64) * 60_000,
                    observed_offsets: obs,
                    total_duration_sec: Some(measured),
                    track: Vec::new(),
                },
                t0 + 300_000 + (i as i64) * 60_000,
            );
        }

        let mae = cand.mae_sec.expect("mae_sec powinno zostac policzone");
        assert!(mae > 180, "mae={mae}");
        assert!(cand.confidence() < 0.3, "confidence={}", cand.confidence());
        // Bramka jakosci wycofuje objazd z eksportu.
        assert!(!cand.is_verified(t0 + 600_000));
        drop(state);
        assert!(engine.export_verified("wroclaw", t0 + 600_000).is_empty());
    }

    #[test]
    fn gps_polyline_simplifies_and_selects_medoid() {
        // Prosta linia z lekkim szumem (< 12 m) powinna zostac uproszczona przez Douglas-Peucker.
        let straight = vec![
            [51.10900, 17.02800],
            [51.10902, 17.02900],
            [51.10901, 17.03000],
            [51.10900, 17.03100],
        ];
        let simplified = simplify_and_round_track(&straight, 12.0, 60);
        assert_eq!(simplified.len(), 2);
        assert_eq!(simplified[0], [51.109, 17.028]);
        assert_eq!(simplified[1], [51.109, 17.031]);

        // 3 slady: 2 zgodne oraz 1 mocno zaszumiony (+0.01 stopnia ~1.1 km).
        // `clean_b` lezy miedzy `clean_a` i `noisy`, wiec jest matematycznym medoidem.
        let clean_a = vec![[51.1090, 17.0280], [51.1060, 17.0295], [51.1085, 17.0390]];
        let clean_b = vec![[51.1090, 17.0280], [51.1061, 17.0296], [51.1085, 17.0390]];
        let noisy = vec![[51.1090, 17.0280], [51.1160, 17.0295], [51.1085, 17.0390]];
        let tracks: Vec<&[[f64; 2]]> = vec![&clean_a, &noisy, &clean_b];
        let medoid = select_medoid_track(&tracks);
        assert_ne!(medoid, noisy);
        assert_eq!(medoid, clean_b);
    }

    #[test]
    fn autonomous_gps_detour_detected_and_revoked_without_alert() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-gps-auto.db"));
        engine.set_city_graph("wroclaw", sample_graph());
        let t0 = 1_700_000_000_000_i64;

        // Brak jakiegokolwiek komunikatu MPK: 2 pojazdy nie wystarcza.
        for (i, vid) in ["a1", "a2"].iter().enumerate() {
            let b = t0 + (i as i64) * 60_000;
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1090, 17.0280, b)], b);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1060, 17.0295, b + 100_000)], b + 100_000);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1055, 17.0345, b + 200_000)], b + 200_000);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1085, 17.0390, b + 300_000)], b + 300_000);
        }
        assert!(engine.export_verified("wroclaw", t0 + 400_000).is_empty());

        // 3. rozny pojazd wykrywa autonomiczny objazd `gps_detected`.
        let b3 = t0 + 420_000;
        engine.observe_vehicles("wroclaw", &[mk_veh("a3", "3", 51.1090, 17.0280, b3)], b3);
        engine.observe_vehicles("wroclaw", &[mk_veh("a3", "3", 51.1060, 17.0295, b3 + 100_000)], b3 + 100_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("a3", "3", 51.1055, 17.0345, b3 + 200_000)], b3 + 200_000);
        engine.observe_vehicles("wroclaw", &[mk_veh("a3", "3", 51.1085, 17.0390, b3 + 300_000)], b3 + 300_000);

        let verified = engine.export_verified("wroclaw", b3 + 310_000);
        assert_eq!(verified.len(), 1);
        assert_eq!(verified[0].source, "gps_detected");
        assert_eq!(verified[0].id, "gps-detour:wroclaw:3:sA:sD");
        assert_eq!(verified[0].confirmations, 3);
        assert!(!verified[0].geometry.is_empty());

        // 3 normalne przejazdy stara trasa (A -> Rynek -> Olawska) usuwaja objazd.
        for (i, vid) in ["n1", "n2", "n3"].iter().enumerate() {
            let b = b3 + 400_000 + (i as i64) * 60_000;
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1090, 17.0280, b)], b);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1100, 17.0320, b + 80_000)], b + 80_000);
            engine.observe_vehicles("wroclaw", &[mk_veh(vid, "3", 51.1085, 17.0390, b + 180_000)], b + 180_000);
        }
        assert!(engine.export_verified("wroclaw", b3 + 700_000).is_empty());
    }

    #[test]
    fn temporary_line_701_verified_with_headway_and_polyline() {
        let engine = DetourEngine::new(Path::new("/tmp/kilometr-temp701.db"));
        engine.set_city_graph("wroclaw", sample_graph());
        let t0 = "2027-01-01T11:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        let feed = DisruptionsFeed {
            alerts: vec![DisruptionAlertRaw {
                id: "alert-701".to_string(),
                headline: "Autobus zastepczy 701".to_string(),
                is_resolved: false,
                is_transit_alert: Some(true),
                already_in_gtfs: false,
                valid_from: None,
                valid_to: None,
                line_changes: Vec::new(),
                temporary_lines: vec![TemporaryLineRaw {
                    line: "701".to_string(),
                    via: vec![
                        "Kazimierza Wielkiego".to_string(),
                        "Krupnicza".to_string(),
                        "Olawska".to_string(),
                    ],
                    frequency_min: Some(15),
                    hours: Vec::new(),
                    details: Some("Za tramwaj linii 3".to_string()),
                }],
            }],
        };

        engine.apply_disruptions_feed("wroclaw", &feed, "e701".to_string(), t0);
        assert!(engine.export_verified_temporary_lines("wroclaw", t0).is_empty());

        // 3 pojazdy linii 701 ruszajace dokladnie co 10 min (600 s).
        for (i, vid) in ["b1", "b2", "b3"].iter().enumerate() {
            let start = t0 + (i as i64) * 600_000;
            let mut v = mk_veh(vid, "701", 51.1090, 17.0280, start);
            v.mode = "bus".to_string();
            engine.observe_vehicles("wroclaw", &[v], start);

            let mut v_mid = mk_veh(vid, "701", 51.1060, 17.0295, start + 120_000);
            v_mid.mode = "bus".to_string();
            engine.observe_vehicles("wroclaw", &[v_mid], start + 120_000);

            let mut v_end = mk_veh(vid, "701", 51.1085, 17.0390, start + 260_000);
            v_end.mode = "bus".to_string();
            engine.observe_vehicles("wroclaw", &[v_end], start + 260_000);
        }

        let temps = engine.export_verified_temporary_lines("wroclaw", t0 + 1_600_000);
        assert_eq!(temps.len(), 1);
        assert_eq!(temps[0].line, "701");
        assert_eq!(temps[0].confirmations, 3);
        assert!((temps[0].headway_sec - 600).abs() <= 30, "headway={}", temps[0].headway_sec);
        assert_eq!(temps[0].stops.len(), 3);
        assert!(temps[0].stops[2].offset_sec > 0);
        assert!(temps[0].last_observed_departure_sec.is_some());
        assert!(!temps[0].geometry.is_empty());
    }
}
