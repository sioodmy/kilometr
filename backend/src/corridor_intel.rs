use dashmap::DashMap;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::Mutex;

use crate::analytics::warsaw_time_bucket;
use crate::models::{
    CityCorridorForecastExport, CorridorSegmentProfileExport, DelayForecastEntryExport,
    RailHotspotsExport, RailStationHotspotExport, RailTripLive, VehicleSnapshot,
};
use crate::storage::{
    LoadedRailHotspot, LoadedStopSegment, RailHotspotKey, RailStationHotspotDelta,
    StopSegmentDelta, StopSegmentKey,
};

const STOP_MATCH_RADIUS_M: f64 = 130.0;
const FORECAST_VEHICLE_RADIUS_M: f64 = 180.0;
const MIN_SEGMENT_ACTUAL_SEC: f64 = 15.0;
const MAX_STOP_DWELL_MS: i64 = 5 * 60_000;
const STALE_VEHICLE_TRACK_MS: i64 = 30 * 60_000;
const MAX_VEHICLE_TRACKS: usize = 30_000;

const RAIL_DEDUP_TTL_MS: i64 = 6 * 3600_000;
const MAX_RAIL_DEDUP_ENTRIES: usize = 60_000;
const MAX_RAIL_DWELL_SEC: f64 = 3600.0;
const MIN_EXPORT_SAMPLES: u64 = 3;
const MIN_SLOW_SEGMENT_GAIN_SEC: i32 = 30;
const MAX_WINDOW_SAMPLES: usize = 32;

const MAX_FORECAST_HOPS: usize = 4;
const MAX_FORECAST_CUM_SEC: i32 = 1500;
const MIN_FORECAST_THRESHOLD_SEC: i32 = 120;
const MAX_FORECAST_ENTRIES: usize = 20;
const MAX_LIVE_FORECAST_ENTRIES: usize = 10;
const MAX_SLOWEST_SEGMENTS: usize = 20;
const SOURCE_DELAY_THRESHOLD_SEC: i32 = 180;
const VEHICLE_LATE_THRESHOLD_SEC: i32 = 120;

/// Wspolny interfejs wezla przystanku (bez kopiowania miedzy CityGtfsGraph i CorridorStopRef).
pub trait CorridorStopNode {
    fn stop_id(&self) -> &str;
    fn name(&self) -> &str;
    fn lat(&self) -> f64;
    fn lon(&self) -> f64;
}

/// Lekka referencja do przystanku bez zaleznosci od prywatnych pol detours.rs.
#[derive(Debug, Clone)]
pub struct CorridorStopRef {
    pub stop_id: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
}

impl CorridorStopNode for CorridorStopRef {
    fn stop_id(&self) -> &str {
        &self.stop_id
    }
    fn name(&self) -> &str {
        &self.name
    }
    fn lat(&self) -> f64 {
        self.lat
    }
    fn lon(&self) -> f64 {
        self.lon
    }
}

impl CorridorStopNode for crate::detours::GraphStop {
    fn stop_id(&self) -> &str {
        &self.stop_id
    }
    fn name(&self) -> &str {
        &self.name
    }
    fn lat(&self) -> f64 {
        self.lat
    }
    fn lon(&self) -> f64 {
        self.lon
    }
}

/// Niemutowalny widok grafu przystankow i skierowanych krawedzi miasta.
pub struct CorridorGraphView<'a, S = CorridorStopRef> {
    pub stops: &'a [S],
    pub edges_tram: &'a [Vec<(usize, i32)>],
    pub edges_bus: &'a [Vec<(usize, i32)>],
}

impl<'a> CorridorGraphView<'a, crate::detours::GraphStop> {
    pub fn from_gtfs(g: &'a crate::detours::CityGtfsGraph) -> Self {
        Self {
            stops: &g.stops,
            edges_tram: &g.edges_tram,
            edges_bus: &g.edges_bus,
        }
    }
}

impl<'a, S: CorridorStopNode> CorridorGraphView<'a, S> {
    pub fn edges_for_mode(&self, mode: &str) -> &'a [Vec<(usize, i32)>] {
        match mode {
            "tram" | "subway" => self.edges_tram,
            _ => self.edges_bus,
        }
    }

    fn scheduled_edge_sec(&self, mode: &str, from_idx: usize, to_idx: usize) -> Option<i32> {
        let adj = self.edges_for_mode(mode);
        let neighbors = adj.get(from_idx)?;
        neighbors
            .iter()
            .find(|(idx, _)| *idx == to_idx)
            .map(|(_, sec)| *sec)
            .filter(|sec| *sec > 0)
    }

    fn nearest_stop(&self, lat: f64, lon: f64, max_dist_m: f64) -> Option<(usize, f64)> {
        if !lat.is_finite() || !lon.is_finite() {
            return None;
        }
        // Szybki filtr prostokatny ogranicza koszt haversine na slabszym sprzecie.
        let dlat_max = max_dist_m / 111_000.0 + 0.0002;
        let cos_lat = lat.to_radians().cos().abs().max(0.1);
        let dlon_max = dlat_max / cos_lat;

        let mut best: Option<(usize, f64)> = None;
        for (idx, stop) in self.stops.iter().enumerate() {
            if (stop.lat() - lat).abs() > dlat_max || (stop.lon() - lon).abs() > dlon_max {
                continue;
            }
            let dist = haversine_m(lat, lon, stop.lat(), stop.lon());
            if dist <= max_dist_m {
                if best.map(|(_, b)| dist < b).unwrap_or(true) {
                    best = Some((idx, dist));
                }
            }
        }
        best
    }
}

#[derive(Debug, Clone)]
struct VehicleStopTrack {
    stop_idx: usize,
    stop_id: String,
    entered_ms: i64,
    last_seen_ms: i64,
    mode: String,
    dwell_expired: bool,
}

#[derive(Debug, Clone)]
struct SegmentProfileState {
    from_stop_name: String,
    to_stop_name: String,
    scheduled_sec: i32,
    sample_count: u64,
    mean_actual_sec: f64,
    ema_actual_sec: f64,
    p90_actual_sec: f64,
    recent_samples: VecDeque<f64>,
}

impl SegmentProfileState {
    fn from_loaded(loaded: LoadedStopSegment) -> Self {
        Self {
            from_stop_name: loaded.from_stop_name,
            to_stop_name: loaded.to_stop_name,
            scheduled_sec: loaded.scheduled_sec,
            sample_count: loaded.sample_count,
            mean_actual_sec: loaded.mean_actual_sec,
            ema_actual_sec: loaded.ema_actual_sec,
            p90_actual_sec: loaded.p90_actual_sec,
            recent_samples: VecDeque::new(),
        }
    }

    fn new(from_stop_name: String, to_stop_name: String, scheduled_sec: i32, actual_sec: f64) -> Self {
        let mut recent_samples = VecDeque::with_capacity(MAX_WINDOW_SAMPLES);
        recent_samples.push_back(actual_sec);
        Self {
            from_stop_name,
            to_stop_name,
            scheduled_sec,
            sample_count: 1,
            mean_actual_sec: actual_sec,
            ema_actual_sec: actual_sec,
            p90_actual_sec: actual_sec,
            recent_samples,
        }
    }

    fn record(&mut self, from_stop_name: &str, to_stop_name: &str, scheduled_sec: i32, actual_sec: f64) {
        self.from_stop_name = from_stop_name.to_string();
        self.to_stop_name = to_stop_name.to_string();
        self.scheduled_sec = scheduled_sec;
        self.sample_count += 1;
        let n = self.sample_count as f64;
        self.mean_actual_sec += (actual_sec - self.mean_actual_sec) / n;
        self.ema_actual_sec = 0.88 * self.ema_actual_sec + 0.12 * actual_sec;
        if actual_sec > self.p90_actual_sec {
            self.p90_actual_sec += 0.135 * (actual_sec - self.p90_actual_sec);
        } else {
            self.p90_actual_sec -= 0.015 * (self.p90_actual_sec - actual_sec);
        }
        push_window(&mut self.recent_samples, actual_sec);
    }

    fn effective_p90(&self) -> f64 {
        window_p90(&self.recent_samples).unwrap_or(self.p90_actual_sec)
    }

    fn delay_gain_sec(&self) -> i32 {
        (self.mean_actual_sec - self.scheduled_sec as f64).round() as i32
    }
}

#[derive(Debug, Clone)]
struct RailHotspotState {
    sample_count: u64,
    mean_delay_gain_sec: f64,
    ema_delay_gain_sec: f64,
    p90_delay_gain_sec: f64,
    mean_dwell_sec: f64,
    dwell_count: u64,
    recent_gains: VecDeque<f64>,
}

impl RailHotspotState {
    fn from_loaded(loaded: LoadedRailHotspot) -> Self {
        Self {
            sample_count: loaded.sample_count,
            mean_delay_gain_sec: loaded.mean_delay_gain_sec,
            ema_delay_gain_sec: loaded.ema_delay_gain_sec,
            p90_delay_gain_sec: loaded.p90_delay_gain_sec,
            mean_dwell_sec: loaded.mean_dwell_sec,
            dwell_count: if loaded.mean_dwell_sec > 0.0 { 1 } else { 0 },
            recent_gains: VecDeque::new(),
        }
    }

    fn new(delay_gain_sec: f64, dwell_sec: Option<f64>) -> Self {
        let mut recent_gains = VecDeque::with_capacity(MAX_WINDOW_SAMPLES);
        recent_gains.push_back(delay_gain_sec);
        let (mean_dwell_sec, dwell_count) = match dwell_sec {
            Some(d) => (d, 1),
            None => (0.0, 0),
        };
        Self {
            sample_count: 1,
            mean_delay_gain_sec: delay_gain_sec,
            ema_delay_gain_sec: delay_gain_sec,
            p90_delay_gain_sec: delay_gain_sec,
            mean_dwell_sec,
            dwell_count,
            recent_gains,
        }
    }

    fn record(&mut self, delay_gain_sec: f64, dwell_sec: Option<f64>) {
        self.sample_count += 1;
        let n = self.sample_count as f64;
        self.mean_delay_gain_sec += (delay_gain_sec - self.mean_delay_gain_sec) / n;
        self.ema_delay_gain_sec = 0.88 * self.ema_delay_gain_sec + 0.12 * delay_gain_sec;
        if delay_gain_sec > self.p90_delay_gain_sec {
            self.p90_delay_gain_sec += 0.135 * (delay_gain_sec - self.p90_delay_gain_sec);
        } else {
            self.p90_delay_gain_sec -= 0.015 * (self.p90_delay_gain_sec - delay_gain_sec);
        }
        if let Some(d) = dwell_sec {
            self.dwell_count += 1;
            let dn = self.dwell_count as f64;
            self.mean_dwell_sec += (d - self.mean_dwell_sec) / dn;
        }
        push_window(&mut self.recent_gains, delay_gain_sec);
    }

    fn effective_p90(&self) -> f64 {
        window_p90(&self.recent_gains).unwrap_or(self.p90_delay_gain_sec)
    }
}

#[derive(Default)]
struct PendingDeltas {
    stop_segments: Vec<StopSegmentDelta>,
    rail_hotspots: Vec<RailStationHotspotDelta>,
}

/// Silnik analityki korytarzowej: profile par przystankow, hotspoty PKP PLK i prognozy +15/+30 min.
pub struct CorridorIntelEngine {
    vehicle_tracks: DashMap<(String, String), VehicleStopTrack>,
    segment_profiles: DashMap<StopSegmentKey, SegmentProfileState>,
    rail_hotspots: DashMap<RailHotspotKey, RailHotspotState>,
    seen_rail_stops: DashMap<(String, i32), i64>,
    rail_trip_last_delay: DashMap<String, (i32, i32, i64)>,
    pending_deltas: Mutex<PendingDeltas>,
}

impl Default for CorridorIntelEngine {
    fn default() -> Self {
        Self::empty()
    }
}

impl CorridorIntelEngine {
    pub fn empty() -> Self {
        Self {
            vehicle_tracks: DashMap::new(),
            segment_profiles: DashMap::new(),
            rail_hotspots: DashMap::new(),
            seen_rail_stops: DashMap::new(),
            rail_trip_last_delay: DashMap::new(),
            pending_deltas: Mutex::new(PendingDeltas::default()),
        }
    }

    pub fn new(
        loaded_segments: HashMap<StopSegmentKey, LoadedStopSegment>,
        loaded_hotspots: HashMap<RailHotspotKey, LoadedRailHotspot>,
    ) -> Self {
        let engine = Self::empty();
        for (k, v) in loaded_segments {
            engine
                .segment_profiles
                .insert(k, SegmentProfileState::from_loaded(v));
        }
        for (k, v) in loaded_hotspots {
            engine
                .rail_hotspots
                .insert(k, RailHotspotState::from_loaded(v));
        }
        engine
    }

    /// Aktualizuje profile przejazdow (stop_a -> stop_b) z migawek GPS pojazdow miejskich.
    pub fn observe_vehicles<S: CorridorStopNode>(
        &self,
        city: &str,
        vehicles: &[VehicleSnapshot],
        graph: &CorridorGraphView<'_, S>,
        now_ms: i64,
    ) {
        if vehicles.is_empty() || graph.stops.is_empty() {
            return;
        }
        if self.vehicle_tracks.len() > MAX_VEHICLE_TRACKS {
            self.prune_vehicle_tracks(now_ms);
        }

        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);

        for veh in vehicles {
            if veh.is_rail || veh.vehicle_id.is_empty() {
                continue;
            }
            let Some(mode) = normalize_transit_mode(&veh.mode) else {
                continue;
            };
            let obs_ms = if veh.timestamp_ms > 0 {
                veh.timestamp_ms
            } else {
                now_ms
            };
            let Some((stop_idx, _)) = graph.nearest_stop(veh.lat, veh.lon, STOP_MATCH_RADIUS_M) else {
                continue;
            };
            let stop = &graph.stops[stop_idx];
            let track_key = (city.to_string(), veh.vehicle_id.clone());

            let maybe_transition = match self.vehicle_tracks.get_mut(&track_key) {
                None => {
                    self.vehicle_tracks.insert(
                        track_key,
                        VehicleStopTrack {
                            stop_idx,
                            stop_id: stop.stop_id().to_string(),
                            entered_ms: obs_ms,
                            last_seen_ms: obs_ms,
                            mode: mode.to_string(),
                            dwell_expired: false,
                        },
                    );
                    None
                }
                Some(mut track) => {
                    if obs_ms < track.last_seen_ms {
                        None
                    } else if track.stop_idx == stop_idx {
                        if obs_ms - track.entered_ms > MAX_STOP_DWELL_MS {
                            track.dwell_expired = true;
                        }
                        track.last_seen_ms = obs_ms;
                        None
                    } else {
                        let prev = track.clone();
                        track.stop_idx = stop_idx;
                        track.stop_id = stop.stop_id().to_string();
                        track.entered_ms = obs_ms;
                        track.last_seen_ms = obs_ms;
                        track.mode = mode.to_string();
                        track.dwell_expired = false;
                        Some(prev)
                    }
                }
            };

            let Some(prev) = maybe_transition else {
                continue;
            };
            // Odrzucamy przestoje > 5 min na petli, stare wpisy i zmiane trybu.
            if prev.dwell_expired
                || prev.mode != mode
                || obs_ms <= prev.entered_ms
                || obs_ms - prev.last_seen_ms > STALE_VEHICLE_TRACK_MS
                || prev.stop_id == stop.stop_id()
            {
                continue;
            }
            let Some(sched_sec) = graph.scheduled_edge_sec(mode, prev.stop_idx, stop_idx) else {
                continue;
            };
            let actual_sec = (obs_ms - prev.entered_ms) as f64 / 1000.0;
            let max_actual_sec = (sched_sec * 4).max(sched_sec + 900) as f64;
            if actual_sec < MIN_SEGMENT_ACTUAL_SEC || actual_sec > max_actual_sec {
                continue;
            }

            let prev_stop = &graph.stops[prev.stop_idx];
            let seg_key = (
                city.to_string(),
                mode.to_string(),
                prev_stop.stop_id().to_string(),
                stop.stop_id().to_string(),
                day_type.clone(),
                hour_bucket,
            );
            self.segment_profiles
                .entry(seg_key)
                .and_modify(|s| s.record(prev_stop.name(), stop.name(), sched_sec, actual_sec))
                .or_insert_with(|| {
                    SegmentProfileState::new(
                        prev_stop.name().to_string(),
                        stop.name().to_string(),
                        sched_sec,
                        actual_sec,
                    )
                });

            if let Ok(mut pending) = self.pending_deltas.lock() {
                pending.stop_segments.push(StopSegmentDelta {
                    city: city.to_string(),
                    mode: mode.to_string(),
                    from_stop_id: prev_stop.stop_id().to_string(),
                    to_stop_id: stop.stop_id().to_string(),
                    from_stop_name: prev_stop.name().to_string(),
                    to_stop_name: stop.name().to_string(),
                    day_type: day_type.clone(),
                    hour_bucket,
                    scheduled_sec: sched_sec,
                    actual_sec,
                });
            }
        }
    }

    /// Rejestruje przyrosty opoznien i czasy postoju na potwierdzonych stacjach PKP PLK.
    pub fn observe_rail_trips(&self, trips: &[RailTripLive], now_ms: i64) {
        if trips.is_empty() {
            return;
        }
        self.prune_rail_caches(now_ms);
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);

        for trip in trips {
            if trip.cancelled || trip.trip_id.is_empty() {
                continue;
            }
            let agency = if trip.agency.trim().is_empty() {
                "PKP".to_string()
            } else {
                trip.agency.trim().to_string()
            };

            let mut confirmed_stops: Vec<_> = trip
                .stops
                .iter()
                .filter(|s| s.confirmed && !s.cancelled)
                .collect();
            if confirmed_stops.is_empty() {
                continue;
            }
            confirmed_stops.sort_by_key(|s| s.seq);

            let prev_state = self
                .rail_trip_last_delay
                .get(&trip.trip_id)
                .map(|r| *r);

            // Najnowsza potwierdzona stacja sluzy do wyznaczenia przyrostu wzgledem poprzedniego stanu pociagu.
            let latest = confirmed_stops[confirmed_stops.len() - 1];
            let dedup_key = (trip.trip_id.clone(), latest.seq);
            let already_seen = self.seen_rail_stops.contains_key(&dedup_key);

            for stop in &confirmed_stops {
                self.seen_rail_stops
                    .entry((trip.trip_id.clone(), stop.seq))
                    .or_insert(now_ms);
            }

            if already_seen {
                continue;
            }

            let Some((prev_seq, prev_delay_sec, _)) = prev_state else {
                // Pierwszy kontakt z pociagiem ustawia stan bazowy bez przypisywania skumulowanego opoznienia.
                self.rail_trip_last_delay
                    .insert(trip.trip_id.clone(), (latest.seq, trip.delay_sec, now_ms));
                continue;
            };

            if latest.seq <= prev_seq {
                continue;
            }

            let delay_gain_sec = (trip.delay_sec - prev_delay_sec).clamp(-1800, 3600) as f64;
            let dwell_sec = compute_rail_dwell_sec(latest.arr.as_deref(), latest.dep.as_deref());
            self.rail_trip_last_delay
                .insert(trip.trip_id.clone(), (latest.seq, trip.delay_sec, now_ms));

            let station_name = latest
                .station_name
                .as_deref()
                .or(latest.stop_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(station_name) = station_name else {
                continue;
            };

            let key = (
                agency.clone(),
                station_name.to_string(),
                day_type.clone(),
                hour_bucket,
            );
            self.rail_hotspots
                .entry(key)
                .and_modify(|s| s.record(delay_gain_sec, dwell_sec))
                .or_insert_with(|| RailHotspotState::new(delay_gain_sec, dwell_sec));

            if let Ok(mut pending) = self.pending_deltas.lock() {
                pending.rail_hotspots.push(RailStationHotspotDelta {
                    agency: agency.clone(),
                    station_name: station_name.to_string(),
                    day_type: day_type.clone(),
                    hour_bucket,
                    delay_gain_sec,
                    dwell_sec,
                });
            }
        }
    }

    /// Zwraca top hotspoty kolejowe PKP PLK (min. 3 probki), posortowane po srednim przyroscie opoznienia.
    pub fn export_rail_hotspots(&self, now_ms: i64) -> RailHotspotsExport {
        let mut hotspots: Vec<RailStationHotspotExport> = self
            .rail_hotspots
            .iter()
            .filter(|entry| entry.value().sample_count >= MIN_EXPORT_SAMPLES)
            .map(|entry| {
                let (agency, station_name, day_type, hour) = entry.key();
                let st = entry.value();
                RailStationHotspotExport {
                    agency: agency.clone(),
                    station_name: station_name.clone(),
                    day_type: day_type.clone(),
                    hour: *hour,
                    sample_count: st.sample_count.min(u32::MAX as u64) as u32,
                    mean_delay_gain_sec: st.mean_delay_gain_sec.round() as i32,
                    p90_delay_gain_sec: st.effective_p90().round() as i32,
                    mean_dwell_sec: st.mean_dwell_sec.round().max(0.0) as i32,
                }
            })
            .collect();

        hotspots.sort_by(|a, b| {
            b.mean_delay_gain_sec
                .cmp(&a.mean_delay_gain_sec)
                .then_with(|| b.p90_delay_gain_sec.cmp(&a.p90_delay_gain_sec))
                .then_with(|| b.mean_dwell_sec.cmp(&a.mean_dwell_sec))
        });
        hotspots.truncate(100);

        RailHotspotsExport {
            schema_version: 1,
            updated_at_ms: now_ms,
            hotspots,
        }
    }

    /// Liczy krotkoterminowa prognoze rozchodzenia sie opoznien (+15/+30 min) oraz najwolniejsze odcinki miasta.
    pub fn compute_corridor_forecast<S: CorridorStopNode>(
        &self,
        city: &str,
        vehicles: &[VehicleSnapshot],
        graph: Option<&CorridorGraphView<'_, S>>,
        now_ms: i64,
    ) -> CityCorridorForecastExport {
        let (day_type, hour) = warsaw_time_bucket(now_ms);
        let next_hour = (hour + 1) % 24;

        let slowest_segments = self.collect_slowest_segments(city, &day_type, hour);
        let forecasts = match graph {
            Some(g) => self.propagate_delays(city, vehicles, g, &day_type, next_hour),
            None => Vec::new(),
        };

        CityCorridorForecastExport {
            schema_version: 1,
            city: city.to_string(),
            updated_at_ms: now_ms,
            day_type,
            hour,
            forecasts,
            slowest_segments,
        }
    }

    /// Lekki helper zwracajacy top 10 prognoz do osadzenia w {city}/live-delays.json.
    pub fn top_live_forecasts<S: CorridorStopNode>(
        &self,
        city: &str,
        vehicles: &[VehicleSnapshot],
        graph: Option<&CorridorGraphView<'_, S>>,
        now_ms: i64,
    ) -> Vec<DelayForecastEntryExport> {
        let mut forecasts = self
            .compute_corridor_forecast(city, vehicles, graph, now_ms)
            .forecasts;
        forecasts.truncate(MAX_LIVE_FORECAST_ENTRIES);
        forecasts
    }

    /// Pobiera i czysci oczekujace delty do zapisu batcha w storage.rs.
    pub fn drain_deltas(&self) -> (Vec<StopSegmentDelta>, Vec<RailStationHotspotDelta>) {
        match self.pending_deltas.lock() {
            Ok(mut pending) => (
                std::mem::take(&mut pending.stop_segments),
                std::mem::take(&mut pending.rail_hotspots),
            ),
            Err(_) => (Vec::new(), Vec::new()),
        }
    }

    fn collect_slowest_segments(
        &self,
        city: &str,
        day_type: &str,
        hour: u8,
    ) -> Vec<CorridorSegmentProfileExport> {
        let mut segments: Vec<CorridorSegmentProfileExport> = self
            .segment_profiles
            .iter()
            .filter(|entry| {
                let (c, _, _, _, dt, h) = entry.key();
                c == city
                    && dt == day_type
                    && *h == hour
                    && entry.value().sample_count >= MIN_EXPORT_SAMPLES
                    && entry.value().delay_gain_sec() >= MIN_SLOW_SEGMENT_GAIN_SEC
            })
            .map(|entry| {
                let (_, mode, from_stop_id, to_stop_id, _, _) = entry.key();
                let st = entry.value();
                CorridorSegmentProfileExport {
                    from_stop_id: from_stop_id.clone(),
                    from_stop_name: st.from_stop_name.clone(),
                    to_stop_id: to_stop_id.clone(),
                    to_stop_name: st.to_stop_name.clone(),
                    mode: mode.clone(),
                    scheduled_sec: st.scheduled_sec,
                    mean_actual_sec: st.mean_actual_sec.round() as i32,
                    p90_actual_sec: st.effective_p90().round() as i32,
                    delay_gain_sec: st.delay_gain_sec(),
                    sample_count: st.sample_count.min(u32::MAX as u64) as u32,
                }
            })
            .collect();

        segments.sort_by(|a, b| {
            b.delay_gain_sec
                .cmp(&a.delay_gain_sec)
                .then_with(|| b.sample_count.cmp(&a.sample_count))
        });
        segments.truncate(MAX_SLOWEST_SEGMENTS);
        segments
    }

    fn propagate_delays<S: CorridorStopNode>(
        &self,
        city: &str,
        vehicles: &[VehicleSnapshot],
        graph: &CorridorGraphView<'_, S>,
        day_type: &str,
        next_hour: u8,
    ) -> Vec<DelayForecastEntryExport> {
        if graph.stops.is_empty() || vehicles.is_empty() {
            return Vec::new();
        }

        // Krok 1: agregacja biezacych opoznien per przystanek.
        let mut node_delays: HashMap<usize, Vec<i32>> = HashMap::new();
        let mut node_lines: HashMap<usize, BTreeSet<String>> = HashMap::new();
        let mut node_modes: HashMap<usize, BTreeSet<&'static str>> = HashMap::new();

        for veh in vehicles {
            if veh.is_rail {
                continue;
            }
            let Some(delay_sec) = veh.delay_sec else {
                continue;
            };
            let Some(mode) = normalize_transit_mode(&veh.mode) else {
                continue;
            };
            let Some((idx, _)) = graph.nearest_stop(veh.lat, veh.lon, FORECAST_VEHICLE_RADIUS_M)
            else {
                continue;
            };
            node_delays.entry(idx).or_default().push(delay_sec);
            if !veh.line.trim().is_empty() {
                node_lines
                    .entry(idx)
                    .or_default()
                    .insert(veh.line.trim().to_string());
            }
            node_modes.entry(idx).or_default().insert(mode);
        }

        let mut current_avg_delay: HashMap<usize, i32> = HashMap::new();
        let mut sources: Vec<(usize, i32, usize)> = Vec::new();

        for (&idx, delays) in &node_delays {
            let sum: i64 = delays.iter().map(|&d| d.max(0) as i64).sum();
            let avg = (sum as f64 / delays.len() as f64).round() as i32;
            current_avg_delay.insert(idx, avg);
            let late_count = delays
                .iter()
                .filter(|&&d| d >= VEHICLE_LATE_THRESHOLD_SEC)
                .count();
            if (late_count >= 2 && avg >= VEHICLE_LATE_THRESHOLD_SEC)
                || avg >= SOURCE_DELAY_THRESHOLD_SEC
            {
                sources.push((idx, avg, late_count));
            }
        }

        if sources.is_empty() {
            return Vec::new();
        }

        // Krok 2: propagacja fali w dol skierowanych krawedzi grafu (tramwaj i autobus).
        struct WaveCandidate {
            pred_15m: i32,
            pred_30m: i32,
            cause_15m: Option<String>,
            cause_30m: Option<String>,
            conf_15m: f32,
            conf_30m: f32,
            lines: BTreeSet<String>,
        }

        let mut candidates: HashMap<usize, WaveCandidate> = HashMap::new();

        for (src_idx, src_delay, late_count) in sources {
            let src_name = graph.stops[src_idx].name().to_string();
            let src_lines = node_lines.get(&src_idx).cloned().unwrap_or_default();
            let allowed_modes: Vec<&'static str> = match node_modes.get(&src_idx) {
                Some(m) => m.iter().copied().collect(),
                None => vec!["tram", "bus"],
            };

            let mut visited_best: HashMap<(usize, &'static str), i32> = HashMap::new();
            let mut queue: VecDeque<(usize, &'static str, usize, i32, f64, bool)> = VecDeque::new();
            for mode in allowed_modes {
                queue.push_back((src_idx, mode, 0, 0, 0.0, false));
                visited_best.insert((src_idx, mode), 0);
            }

            while let Some((u, mode, hops, cum_sec, hist_gain, used_hist)) = queue.pop_front() {
                if hops >= MAX_FORECAST_HOPS {
                    continue;
                }
                let adj = graph.edges_for_mode(mode);
                let Some(neighbors) = adj.get(u) else {
                    continue;
                };
                for &(v, edge_sec) in neighbors {
                    if v == src_idx || edge_sec <= 0 {
                        continue;
                    }
                    let next_hops = hops + 1;
                    let next_cum = cum_sec + edge_sec;
                    if next_cum > MAX_FORECAST_CUM_SEC {
                        continue;
                    }
                    if let Some(&prev_best) = visited_best.get(&(v, mode)) {
                        if prev_best <= next_cum {
                            continue;
                        }
                    }
                    visited_best.insert((v, mode), next_cum);

                    let (edge_hist_gain, has_hist) = self.historical_edge_gain(
                        city,
                        mode,
                        graph.stops[u].stop_id(),
                        graph.stops[v].stop_id(),
                        day_type,
                        next_hour,
                    );
                    let next_hist_gain = hist_gain + edge_hist_gain;
                    let next_used_hist = used_hist || has_hist;

                    let hop_att = (-(next_hops as f64) * 0.25).exp();
                    let w15 = time_window_weight_15m(next_cum);
                    let w30 = time_window_weight_30m(next_cum);

                    let wave_15 = ((src_delay as f64) * hop_att * w15 + next_hist_gain * 0.7)
                        .round()
                        .max(0.0) as i32;
                    let wave_30 = ((src_delay as f64) * hop_att * 0.65 * w30 + next_hist_gain)
                        .round()
                        .max(0.0) as i32;

                    let base_conf =
                        forecast_confidence(late_count, next_hops, next_used_hist, src_delay);

                    let entry = candidates.entry(v).or_insert_with(|| {
                        let own_lines = node_lines.get(&v).cloned().unwrap_or_default();
                        WaveCandidate {
                            pred_15m: 0,
                            pred_30m: 0,
                            cause_15m: None,
                            cause_30m: None,
                            conf_15m: 0.0,
                            conf_30m: 0.0,
                            lines: own_lines,
                        }
                    });
                    if wave_15 > entry.pred_15m {
                        entry.pred_15m = wave_15;
                        entry.cause_15m = Some(src_name.clone());
                        entry.conf_15m = base_conf;
                    }
                    if wave_30 > entry.pred_30m {
                        entry.pred_30m = wave_30;
                        entry.cause_30m = Some(src_name.clone());
                        entry.conf_30m = (base_conf * 0.85).max(0.2);
                    }
                    for l in &src_lines {
                        entry.lines.insert(l.clone());
                    }

                    queue.push_back((v, mode, next_hops, next_cum, next_hist_gain, next_used_hist));
                }
            }
        }

        let mut results: Vec<DelayForecastEntryExport> = candidates
            .into_iter()
            .filter_map(|(idx, cand)| {
                let current_delay_sec = current_avg_delay.get(&idx).copied().unwrap_or(0);
                let pred_15 = cand.pred_15m.max(0);
                let pred_30 = cand.pred_30m.max(0);
                if pred_15 < MIN_FORECAST_THRESHOLD_SEC && pred_30 < MIN_FORECAST_THRESHOLD_SEC {
                    return None;
                }
                let stop = &graph.stops[idx];
                let cause_hub_name = if pred_15 >= pred_30 {
                    cand.cause_15m.or(cand.cause_30m)
                } else {
                    cand.cause_30m.or(cand.cause_15m)
                };
                let confidence = if pred_15 >= pred_30 {
                    cand.conf_15m
                } else {
                    cand.conf_30m
                };
                let affected_lines: Vec<String> = cand.lines.into_iter().take(5).collect();
                Some(DelayForecastEntryExport {
                    hub_id: stop.stop_id().to_string(),
                    hub_name: stop.name().to_string(),
                    lat: stop.lat(),
                    lon: stop.lon(),
                    current_delay_sec,
                    predicted_15m_sec: pred_15,
                    predicted_30m_sec: pred_30,
                    confidence: (confidence * 100.0).round() / 100.0,
                    cause_hub_name,
                    affected_lines,
                })
            })
            .collect();

        results.sort_by(|a, b| {
            b.predicted_15m_sec
                .max(b.predicted_30m_sec)
                .cmp(&a.predicted_15m_sec.max(a.predicted_30m_sec))
                .then_with(|| b.predicted_15m_sec.cmp(&a.predicted_15m_sec))
        });
        results.truncate(MAX_FORECAST_ENTRIES);
        results
    }

    fn historical_edge_gain(
        &self,
        city: &str,
        mode: &str,
        from_stop_id: &str,
        to_stop_id: &str,
        day_type: &str,
        hour_bucket: u8,
    ) -> (f64, bool) {
        let key = (
            city.to_string(),
            mode.to_string(),
            from_stop_id.to_string(),
            to_stop_id.to_string(),
            day_type.to_string(),
            hour_bucket,
        );
        let Some(entry) = self.segment_profiles.get(&key) else {
            return (0.0, false);
        };
        let gain = (entry.ema_actual_sec - entry.scheduled_sec as f64).max(0.0);
        let weight = (entry.sample_count as f64) / ((entry.sample_count as f64) + 5.0);
        (gain * weight, entry.sample_count >= MIN_EXPORT_SAMPLES)
    }

    fn prune_vehicle_tracks(&self, now_ms: i64) {
        let cutoff = now_ms - STALE_VEHICLE_TRACK_MS;
        self.vehicle_tracks.retain(|_, v| v.last_seen_ms >= cutoff);
    }

    fn prune_rail_caches(&self, now_ms: i64) {
        let cutoff = now_ms - RAIL_DEDUP_TTL_MS;
        if self.seen_rail_stops.len() > MAX_RAIL_DEDUP_ENTRIES {
            self.seen_rail_stops.retain(|_, ts| *ts >= cutoff);
        }
        if self.rail_trip_last_delay.len() > MAX_RAIL_DEDUP_ENTRIES / 2 {
            self.rail_trip_last_delay.retain(|_, (_, _, ts)| *ts >= cutoff);
        }
    }
}

fn normalize_transit_mode(mode: &str) -> Option<&'static str> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "tram" | "subway" => Some("tram"),
        "bus" | "trolleybus" => Some("bus"),
        _ => None,
    }
}

fn push_window(buf: &mut VecDeque<f64>, val: f64) {
    if buf.len() >= MAX_WINDOW_SAMPLES {
        buf.pop_front();
    }
    buf.push_back(val);
}

fn window_p90(buf: &VecDeque<f64>) -> Option<f64> {
    if buf.is_empty() {
        return None;
    }
    let mut sorted: Vec<f64> = buf.iter().copied().collect();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let idx = ((sorted.len() as f64 - 1.0) * 0.90).round() as usize;
    sorted.get(idx).copied()
}

fn time_window_weight_15m(cum_sec: i32) -> f64 {
    if cum_sec <= 0 {
        0.0
    } else if cum_sec < 180 {
        0.9
    } else if cum_sec <= 960 {
        1.0
    } else if cum_sec <= 1200 {
        0.65
    } else {
        0.3
    }
}

fn time_window_weight_30m(cum_sec: i32) -> f64 {
    if cum_sec <= 0 {
        0.0
    } else if cum_sec < 300 {
        0.75
    } else if cum_sec <= MAX_FORECAST_CUM_SEC {
        1.0
    } else {
        0.5
    }
}

fn forecast_confidence(late_count: usize, hops: usize, has_hist: bool, src_delay: i32) -> f32 {
    let mut conf = 0.45_f32;
    if late_count >= 2 {
        conf += 0.18;
    } else if src_delay >= 300 {
        conf += 0.10;
    }
    if has_hist {
        conf += 0.15;
    }
    conf -= (hops as f32) * 0.06;
    conf.clamp(0.2, 0.95)
}

fn compute_rail_dwell_sec(arr_opt: Option<&str>, dep_opt: Option<&str>) -> Option<f64> {
    let arr_s = arr_opt?;
    let dep_s = dep_opt?;
    let arr_sec = parse_time_sec(arr_s)?;
    let dep_sec = parse_time_sec(dep_s)?;
    let mut diff = dep_sec - arr_sec;
    // Obsluga przejscia przez polnoc dla prostego formatu HH:MM.
    if diff < -12 * 3600 {
        diff += 24 * 3600;
    }
    if diff < 0 || diff as f64 > MAX_RAIL_DWELL_SEC {
        return None;
    }
    Some(diff as f64)
}

fn parse_time_sec(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if let Ok(ts) = trimmed.parse::<jiff::Timestamp>() {
        return Some(ts.as_second());
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() == 2 || parts.len() == 3 {
        let h: i64 = parts[0].parse().ok()?;
        let m: i64 = parts[1].parse().ok()?;
        let s: i64 = if parts.len() == 3 {
            parts[2].parse().ok()?
        } else {
            0
        };
        if (0..=29).contains(&h) && (0..60).contains(&m) && (0..60).contains(&s) {
            return Some(h * 3600 + m * 60 + s);
        }
    }
    None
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
    use crate::models::RailStopUpdate;

    fn make_vehicle(
        id: &str,
        line: &str,
        mode: &str,
        lat: f64,
        lon: f64,
        delay_sec: Option<i32>,
        ts_ms: i64,
    ) -> VehicleSnapshot {
        VehicleSnapshot {
            city: "wroclaw".to_string(),
            vehicle_id: id.to_string(),
            line: line.to_string(),
            mode: mode.to_string(),
            lat,
            lon,
            bearing: None,
            delay_sec,
            timestamp_ms: ts_ms,
            headsign: None,
            brigade: None,
            model: None,
            agency: None,
            current_stop: None,
            next_stop: None,
            upcoming_stops: Vec::new(),
            source: "mpk_wroclaw".to_string(),
            is_rail: false,
        }
    }

    #[test]
    fn segment_profiles_reject_loop_outlier_and_compute_mean_gain() {
        let stops = vec![
            CorridorStopRef {
                stop_id: "A".to_string(),
                name: "Przystanek A".to_string(),
                lat: 51.1100,
                lon: 17.0300,
            },
            CorridorStopRef {
                stop_id: "B".to_string(),
                name: "Przystanek B".to_string(),
                lat: 51.1150,
                lon: 17.0300,
            },
        ];
        let edges_tram = vec![vec![(1usize, 90)], vec![]];
        let edges_bus = vec![vec![], vec![]];
        let graph = CorridorGraphView {
            stops: &stops,
            edges_tram: &edges_tram,
            edges_bus: &edges_bus,
        };

        let engine = CorridorIntelEngine::empty();
        let base_ms = "2027-01-04T08:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        // 4 poprawne przejazdy A -> B w czasie 150 s (rozklad 90 s).
        for i in 0..4 {
            let vid = format!("T{i}");
            let v_a = make_vehicle(&vid, "10", "tram", 51.1100, 17.0300, Some(60), base_ms);
            let v_b = make_vehicle(
                &vid,
                "10",
                "tram",
                51.1150,
                17.0300,
                Some(120),
                base_ms + 150_000,
            );
            engine.observe_vehicles("wroclaw", &[v_a], &graph, base_ms);
            engine.observe_vehicles("wroclaw", &[v_b], &graph, base_ms + 150_000);
        }

        // 1 pojazd stojacy 25 min na przystanku A (outlier 1500 s).
        let v_out_start = make_vehicle("OUT", "10", "tram", 51.1100, 17.0300, Some(0), base_ms);
        let v_out_wait = make_vehicle(
            "OUT",
            "10",
            "tram",
            51.1100,
            17.0300,
            Some(600),
            base_ms + 600_000,
        );
        let v_out_end = make_vehicle(
            "OUT",
            "10",
            "tram",
            51.1150,
            17.0300,
            Some(1500),
            base_ms + 1_500_000,
        );
        engine.observe_vehicles("wroclaw", &[v_out_start], &graph, base_ms);
        engine.observe_vehicles("wroclaw", &[v_out_wait], &graph, base_ms + 600_000);
        engine.observe_vehicles("wroclaw", &[v_out_end], &graph, base_ms + 1_500_000);

        let export = engine.compute_corridor_forecast("wroclaw", &[], Some(&graph), base_ms + 150_000);
        assert_eq!(export.slowest_segments.len(), 1);
        let seg = &export.slowest_segments[0];
        assert_eq!(seg.sample_count, 4);
        assert_eq!(seg.scheduled_sec, 90);
        assert_eq!(seg.mean_actual_sec, 150);
        assert_eq!(seg.delay_gain_sec, 60);

        let (seg_deltas, _) = engine.drain_deltas();
        assert_eq!(seg_deltas.len(), 4);
    }

    #[test]
    fn delay_wave_propagates_downstream_and_stays_empty_without_congestion() {
        let stops = vec![
            CorridorStopRef {
                stop_id: "H0".to_string(),
                name: "H0".to_string(),
                lat: 51.1000,
                lon: 17.0300,
            },
            CorridorStopRef {
                stop_id: "H1".to_string(),
                name: "H1".to_string(),
                lat: 51.1050,
                lon: 17.0300,
            },
            CorridorStopRef {
                stop_id: "H2".to_string(),
                name: "H2".to_string(),
                lat: 51.1100,
                lon: 17.0300,
            },
            CorridorStopRef {
                stop_id: "H3".to_string(),
                name: "H3".to_string(),
                lat: 51.1150,
                lon: 17.0300,
            },
        ];
        // Krawedzie co 180 s: H0 -> H1 (180 s) -> H2 (360 s) -> H3 (540 s).
        let edges_tram = vec![
            vec![(1usize, 180)],
            vec![(2usize, 180)],
            vec![(3usize, 180)],
            vec![],
        ];
        let edges_bus = vec![vec![], vec![], vec![], vec![]];
        let graph = CorridorGraphView {
            stops: &stops,
            edges_tram: &edges_tram,
            edges_bus: &edges_bus,
        };

        let engine = CorridorIntelEngine::empty();
        let now_ms = "2027-01-04T08:30:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        // Bez zatoru prognoza powinna byc pusta.
        let calm = vec![
            make_vehicle("T1", "1", "tram", 51.1000, 17.0300, Some(30), now_ms),
            make_vehicle("T2", "1", "tram", 51.1100, 17.0300, Some(0), now_ms),
        ];
        let calm_export = engine.compute_corridor_forecast("wroclaw", &calm, Some(&graph), now_ms);
        assert!(calm_export.forecasts.is_empty());

        // Silny zator na H0 (+480 s) przy czystym obecnie H2 (0 s).
        let congested = vec![
            make_vehicle("T1", "1", "tram", 51.1000, 17.0300, Some(480), now_ms),
            make_vehicle("T2", "2", "tram", 51.1000, 17.0300, Some(480), now_ms),
            make_vehicle("T3", "1", "tram", 51.1100, 17.0300, Some(0), now_ms),
        ];
        let export =
            engine.compute_corridor_forecast("wroclaw", &congested, Some(&graph), now_ms);
        let h2 = export
            .forecasts
            .iter()
            .find(|f| f.hub_id == "H2")
            .expect("prognoza dla H2");
        assert_eq!(h2.current_delay_sec, 0);
        assert!(h2.predicted_15m_sec > 150, "predicted_15m_sec={}", h2.predicted_15m_sec);
        assert_eq!(h2.cause_hub_name.as_deref(), Some("H0"));
        assert!(h2.affected_lines.contains(&"1".to_string()));
    }

    #[test]
    fn rail_hotspots_deduplicate_trip_seq_and_aggregate_gain_and_dwell() {
        let engine = CorridorIntelEngine::empty();
        let now_ms = "2027-01-04T09:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        for i in 0..4 {
            let trip_id = format!("IC-{i}");
            let step1 = RailTripLive {
                trip_id: trip_id.clone(),
                start_date: Some("2027-01-04".to_string()),
                agency: "PKP".to_string(),
                numbers: vec![format!("610{i}")],
                cancelled: false,
                detour: false,
                delay_sec: 0,
                last_confirmed_seq: Some(1),
                last_station: Some("Opole Glowne".to_string()),
                stops: vec![RailStopUpdate {
                    seq: 1,
                    stop_id: Some("opole".to_string()),
                    station_name: Some("Opole Glowne".to_string()),
                    arr: Some("2027-01-04T08:00:00Z".to_string()),
                    dep: Some("2027-01-04T08:02:00Z".to_string()),
                    platform: Some("1".to_string()),
                    track: Some("2".to_string()),
                    confirmed: true,
                    cancelled: false,
                }],
            };
            let step2 = RailTripLive {
                trip_id,
                start_date: Some("2027-01-04".to_string()),
                agency: "PKP".to_string(),
                numbers: vec![format!("610{i}")],
                cancelled: false,
                detour: false,
                delay_sec: 300,
                last_confirmed_seq: Some(2),
                last_station: Some("Wrocław Główny".to_string()),
                stops: vec![
                    step1.stops[0].clone(),
                    RailStopUpdate {
                        seq: 2,
                        stop_id: Some("wro".to_string()),
                        station_name: Some("Wrocław Główny".to_string()),
                        arr: Some("2027-01-04T08:50:00Z".to_string()),
                        dep: Some("2027-01-04T08:53:00Z".to_string()),
                        platform: Some("3".to_string()),
                        track: Some("1".to_string()),
                        confirmed: true,
                        cancelled: false,
                    },
                ],
            };

            engine.observe_rail_trips(&[step1], now_ms);
            // Wielokrotne wywolanie dla tego samego (trip_id, seq) nie moze pompowac sample_count.
            engine.observe_rail_trips(&[step2.clone()], now_ms + 30_000);
            engine.observe_rail_trips(&[step2.clone()], now_ms + 60_000);
            engine.observe_rail_trips(&[step2], now_ms + 90_000);
        }

        let export = engine.export_rail_hotspots(now_ms + 120_000);
        assert_eq!(export.hotspots.len(), 1);
        let hs = &export.hotspots[0];
        assert_eq!(hs.agency, "PKP");
        assert_eq!(hs.station_name, "Wrocław Główny");
        assert_eq!(hs.sample_count, 4);
        assert_eq!(hs.mean_delay_gain_sec, 300);
        assert_eq!(hs.mean_dwell_sec, 180);

        let (_, hs_deltas) = engine.drain_deltas();
        assert_eq!(hs_deltas.len(), 4);
    }
}
