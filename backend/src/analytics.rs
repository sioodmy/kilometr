use jiff::civil::{Date, Weekday};
use dashmap::DashMap;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ops::{Deref, DerefMut};
use std::sync::{Mutex, RwLock};

use crate::models::{
    AnomaliesResponse, Bbox, CityDelayCoverage, CityDelayProfilesExport, CityHubProfileExport,
    CityLineDirectionProfileExport, CityLineProfileExport, CityLiveAnomalyExport,
    CityLiveBottleneckExport, CityLiveBottleneckLineExport, CityLiveDelaysExport,
    CityLiveHubExport, CityLiveLineExport, CityWeatherSnapshot,
    CoverageExport, DelayEstimateLegInput, DelayEstimateLegOutput, DelayEstimateRequest,
    DelayEstimateResponse, HeatmapCitySummary, HeatmapResponse, HeatmapZone, HourlyDelayPoint,
    HubDelaySummary, HubsDelayResponse, LineDelaySummary, LinesDelayResponse,
    MatchedVehicleInfo, ModeCalibrationExport, NetworkSummaryCarrier, NetworkSummaryCity,
    NetworkSummaryExport, NetworkSummaryHub, NetworkSummaryWeather, RailCarrierProfileExport,
    RailDelayProfilesExport, RailDisruption, RailLiveCarrierSummary, RailLiveDelaysExport,
    RailLiveTrainEntry, RailTrainProfileExport, RailTripLive, RouteHotspotInsight,
    RouteInsightsRequest, RouteInsightsResponse, TrafficAnomaly, TransferRiskInsight,
    VehicleSnapshot, VehiclesResponse,
};
use crate::storage::{
    CellProfileDelta, CellProfileKey, HistoricalProfile, HubMetaKey, HubProfileDelta,
    HubProfileKey, LineDirMetaKey, LineDirProfileDelta, LineDirProfileKey, LineProfileDelta,
    LineProfileKey, LoadedProfiles, ObservationRecord, PersistenceBatch, RailHistoricalProfile,
    RailProfileDelta, RailProfileKey,
};

/// Krok siatki przestrzennej (~350m w Polsce).
const CELL_LAT_STEP: f64 = 0.00315;
const CELL_LON_STEP: f64 = 0.0050;
/// Maksymalny wiek pojazdu w oknie live [ms].
const MAX_VEHICLE_AGE_MS: i64 = 180_000;
/// Okno przesuwne dla bieżącej analityki live [s] (10 min bieżące + 10 min poprzednie na trend).
const LIVE_WINDOW_SECS: i64 = 600;
const FULL_WINDOW_SECS: i64 = 1200;
/// Prog uznania pojazdu za opozniony [s].
const LATE_THRESHOLD_SEC: i32 = 180;
/// Limit sanitarny opoznien miejskich [s] (2h) i kolejowych (5h).
const MAX_URBAN_DELAY_SEC: i32 = 7200;
const MAX_RAIL_DELAY_SEC: i32 = 18_000;
/// Limit rozmiaru surowego batcha obserwacji w jednym oknie zrzutu.
const MAX_OBSERVATIONS_PER_BATCH: usize = 4000;
/// Promien dryfu GPS [m], ponizej ktorego uznajemy, ze pojazd stoi w miejscu.
const STATIONARY_RADIUS_M: f64 = 38.0;
/// Minimalny czas postoju z opoznieniem [ms], aby uznac pojazd za zablokowany w zatorze.
const STALL_MIN_MS: i64 = 150_000;
/// Czas wygaszania wykrytej anomalii po udroznieniu ruchu [ms].
const ANOMALY_HOLD_MS: i64 = 180_000;
/// Promien [m], ponizej ktorego uznajemy pojazd za nieruchomy przy zapisie profili historycznych.
const HIST_STATIONARY_RADIUS_M: f64 = 40.0;
/// Minimalny odstep [ms] miedzy probkami historycznymi stojacego pojazdu (5 min).
const HIST_STATIONARY_THROTTLE_MS: i64 = 300_000;
/// Po 10 min postoju z delay <= 30 s pomijamy zapis historyczny (prawdopodobna petla).
const HIST_TERMINUS_MIN_MS: i64 = 600_000;
const HIST_TERMINUS_MAX_DELAY_SEC: i32 = 30;
/// Na ostatnim przystanku (upcoming_stops == 1) opoznienie >= 15 min to zwykle niezamknieta sesja po kursie.
const STALE_FINAL_STOP_DELAY_SEC: i32 = 900;
/// Progi i limity eksportu Warstwy A do R2.
const EXPORT_MIN_BUCKET_SAMPLES: u64 = 3;
const EXPORT_MIN_HUB_TOTAL_SAMPLES: u64 = 10;
const EXPORT_MAX_HUBS: usize = 250;
const EXPORT_MAX_DIRECTIONS_PER_LINE: usize = 6;
const EXPORT_MAX_TRAINS: usize = 1500;
/// Maksymalny wiek aktywnych utrudnien kolejowych w pamieci [ms] (30 min).
const MAX_DISRUPTION_AGE_MS: i64 = 1_800_000;
/// Maksymalny wiek migawki pogody, po ktorym mnoznik bufora wraca do 1.0 [ms] (2 h).
const MAX_WEATHER_AGE_MS: i64 = 7_200_000;
/// Maksymalny bufor przesiadki po uwzglednieniu pogody [s].
const MAX_TRANSFER_BUFFER_SEC: i32 = 600;
/// Progi kalibracji wygasania opoznien (half-life) dla pojazdow w ruchu.
const CALIB_MIN_DT_MS: i64 = 5 * 60_000;
const CALIB_MAX_DT_MS: i64 = 20 * 60_000;
const CALIB_MIN_DISTANCE_M: f64 = 500.0;
const CALIB_MIN_PREV_DELAY_SEC: i32 = 180;
const CALIB_MAX_RATIO: f64 = 2.5;
/// Progi detekcji miejsc, w ktorych pojazdy realnie lapia opoznienie.
const BOTTLENECK_WINDOW_SECS: i64 = 900;
const BOTTLENECK_MIN_DT_MS: i64 = 20_000;
const BOTTLENECK_MAX_DT_MS: i64 = 240_000;
const BOTTLENECK_MIN_GAIN_SEC: i32 = -480;
const BOTTLENECK_MAX_GAIN_SEC: i32 = 900;
const BOTTLENECK_MIN_AFFECTED_VEHICLES: usize = 2;
const BOTTLENECK_MIN_AVG_GAIN_SEC: i32 = 30;
const BOTTLENECK_MAX_EXPORT: usize = 10;

#[derive(Debug, Clone)]
struct PrevBottleneckState {
    lat: f64,
    lon: f64,
    delay_sec: i32,
    ts_ms: i64,
    line: String,
    headsign_norm: Option<String>,
    current_stop: Option<String>,
}

#[derive(Debug, Clone)]
struct BottleneckSample {
    ts_sec: i64,
    vehicle_id: String,
    seg_key: String,
    label: String,
    from_stop: Option<String>,
    to_stop: Option<String>,
    lat: f64,
    lon: f64,
    cell_lat: i32,
    cell_lon: i32,
    line: String,
    mode: String,
    gain_sec: i32,
    delay_sec: i32,
    stalled: bool,
}

#[derive(Debug, Clone)]
struct PrevMovingDelay {
    lat: f64,
    lon: f64,
    delay_sec: i32,
    ts_ms: i64,
}

#[derive(Debug, Clone, Default)]
struct CalibrationAccum {
    sample_count: u64,
    ratio_sum: f64,
}

#[derive(Debug, Clone)]
struct VehicleMotionState {
    anchor_lat: f64,
    anchor_lon: f64,
    stationary_since_ms: i64,
    last_seen_ms: i64,
}

#[derive(Debug, Clone)]
struct VehicleHistState {
    last_lat: f64,
    last_lon: f64,
    stationary_since_ms: i64,
    last_recorded_ms: i64,
    last_seen_ms: i64,
}

#[derive(Debug, Default)]
struct CityVehicleBucket {
    urban: Vec<VehicleSnapshot>,
    urban_updated_at: i64,
    rail: Vec<VehicleSnapshot>,
    rail_updated_at: i64,
    /// Ostatnia minuta (epoch_sec / 60) zapisu obserwacji danego pojazdu (deduplikacja).
    last_recorded_min: HashMap<String, i64>,
    /// Stan ruchu pojazdow pod anti-bias profili historycznych (osobny od detektora zatorow).
    hist_state: HashMap<String, VehicleHistState>,
    /// Stan ruchu pojazdow do deterministycznego wykrywania zatorow.
    motion: HashMap<String, VehicleMotionState>,
    /// Poprzedni pomiar pojazdow miejskich do liczenia przyrostu opoznienia na odcinkach.
    prev_bottleneck: HashMap<String, PrevBottleneckState>,
    /// 15-minutowe okno zdarzen przyrostu/odrabiania opoznienia na odcinkach.
    bottleneck_samples: VecDeque<BottleneckSample>,
    /// Aktywne anomalie z histereza i czasem trwania.
    anomalies: HashMap<String, TrafficAnomaly>,
}

#[derive(Debug, Clone)]
struct WindowSample {
    ts_sec: i64,
    line: String,
    mode: String,
    delay_sec: i32,
    lat: f64,
    lon: f64,
    cell_lat: i32,
    cell_lon: i32,
    hub_key: Option<String>,
    hub_name: Option<String>,
    direction_key: Option<String>,
    direction_name: Option<String>,
    record_history: bool,
}

#[derive(Debug, Default)]
pub struct RailFeedCache {
    pub updated_at_ms: i64,
    pub timestamp_iso: String,
    pub etag: String,
    pub source: String,
    pub by_trip_id: HashMap<String, RailTripLive>,
    pub by_number: HashMap<String, Vec<RailTripLive>>,
}

#[derive(Debug, Clone)]
struct TrackedProfile {
    profile: HistoricalProfile,
    /// Czas ostatniej aktualizacji profilu [epoch s]; 0 dla wpisow wczytanych ze starszego zrzutu.
    updated_at: i64,
}

impl Deref for TrackedProfile {
    type Target = HistoricalProfile;

    fn deref(&self) -> &Self::Target {
        &self.profile
    }
}

impl DerefMut for TrackedProfile {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.profile
    }
}

pub struct AnalyticsEngine {
    cities: DashMap<String, CityVehicleBucket>,
    windows: DashMap<String, VecDeque<WindowSample>>,
    rail_feed: RwLock<RailFeedCache>,
    rail_disruptions: RwLock<(i64, Vec<RailDisruption>)>,
    line_profiles: DashMap<LineProfileKey, HistoricalProfile>,
    line_dir_profiles: DashMap<LineDirProfileKey, TrackedProfile>,
    line_dir_meta: DashMap<LineDirMetaKey, String>,
    hub_profiles: DashMap<HubProfileKey, TrackedProfile>,
    cell_profiles: DashMap<CellProfileKey, TrackedProfile>,
    rail_profiles: DashMap<RailProfileKey, RailHistoricalProfile>,
    hub_meta: DashMap<HubMetaKey, (String, f64, f64)>,
    line_modes: DashMap<(String, String), String>,
    weather: DashMap<String, CityWeatherSnapshot>,
    prev_moving_delay: DashMap<(String, String), PrevMovingDelay>,
    calibration: DashMap<String, CalibrationAccum>,
    pending_batch: Mutex<PersistenceBatch>,
    boosted_cities: DashMap<String, i64>,
}

impl AnalyticsEngine {
    pub fn new(loaded: LoadedProfiles) -> Self {
        let line_profiles = DashMap::with_capacity(loaded.lines.len());
        for (k, v) in loaded.lines {
            line_profiles.insert(k, v);
        }
        let line_dir_profiles = DashMap::with_capacity(loaded.line_dirs.len());
        for (k, v) in loaded.line_dirs {
            line_dir_profiles.insert(
                k,
                TrackedProfile {
                    profile: v,
                    updated_at: 0,
                },
            );
        }
        let line_dir_meta = DashMap::with_capacity(loaded.line_dir_meta.len());
        for (k, v) in loaded.line_dir_meta {
            line_dir_meta.insert(k, v);
        }
        let hub_profiles = DashMap::with_capacity(loaded.hubs.len());
        for (k, v) in loaded.hubs {
            hub_profiles.insert(
                k,
                TrackedProfile {
                    profile: v,
                    updated_at: 0,
                },
            );
        }
        let cell_profiles = DashMap::with_capacity(loaded.cells.len());
        for (k, v) in loaded.cells {
            cell_profiles.insert(
                k,
                TrackedProfile {
                    profile: v,
                    updated_at: 0,
                },
            );
        }
        let rail_profiles = DashMap::with_capacity(loaded.rails.len());
        for (k, v) in loaded.rails {
            rail_profiles.insert(k, v);
        }
        let hub_meta = DashMap::with_capacity(loaded.hub_meta.len());
        for (k, v) in loaded.hub_meta {
            hub_meta.insert(k, v);
        }

        Self {
            cities: DashMap::new(),
            windows: DashMap::new(),
            rail_feed: RwLock::new(RailFeedCache::default()),
            rail_disruptions: RwLock::new((0, Vec::new())),
            line_profiles,
            line_dir_profiles,
            line_dir_meta,
            hub_profiles,
            cell_profiles,
            rail_profiles,
            hub_meta,
            line_modes: DashMap::new(),
            weather: DashMap::new(),
            prev_moving_delay: DashMap::new(),
            calibration: DashMap::new(),
            pending_batch: Mutex::new(PersistenceBatch::default()),
            boosted_cities: DashMap::new(),
        }
    }

    pub fn set_city_weather(&self, city: &str, snapshot: CityWeatherSnapshot) {
        self.weather.insert(city.to_string(), snapshot);
    }

    pub fn city_weather(&self, city: &str, now_ms: i64) -> Option<CityWeatherSnapshot> {
        self.weather.get(city).and_then(|w| {
            if now_ms - w.updated_at_ms <= MAX_WEATHER_AGE_MS {
                Some(w.clone())
            } else {
                None
            }
        })
    }

    pub fn weather_buffer_multiplier(&self, city: &str, now_ms: i64) -> f64 {
        self.city_weather(city, now_ms)
            .map(|w| w.buffer_multiplier)
            .unwrap_or(1.0)
    }

    pub fn mark_city_demand(&self, city: &str, now_ms: i64) {
        self.boosted_cities.insert(city.to_string(), now_ms);
    }

    pub fn is_city_boosted(&self, city: &str, now_ms: i64, boost_ttl_secs: u64) -> bool {
        self.boosted_cities
            .get(city)
            .map(|ts| now_ms - *ts <= (boost_ttl_secs as i64) * 1000)
            .unwrap_or(false)
    }

    pub fn boosted_cities(&self, now_ms: i64, boost_ttl_secs: u64) -> Vec<String> {
        let ttl_ms = (boost_ttl_secs as i64) * 1000;
        let mut out = Vec::new();
        for entry in self.boosted_cities.iter() {
            if now_ms - *entry.value() <= ttl_ms {
                out.push(entry.key().clone());
            }
        }
        out.sort();
        out
    }

    pub fn total_vehicles_in_memory(&self) -> usize {
        self.cities
            .iter()
            .map(|c| c.urban.len() + c.rail.len())
            .sum()
    }

    /// Zwraca biezace swieze pojazdy miejskie z pamieci RAM (do prognoz korytarzowych).
    pub fn city_vehicles_snapshot(&self, city: &str, now_ms: i64) -> Vec<VehicleSnapshot> {
        const FRESH_MS: i64 = 300_000;
        let Some(bucket) = self.cities.get(city) else {
            return Vec::new();
        };
        bucket
            .urban
            .iter()
            .filter(|v| now_ms - v.timestamp_ms <= FRESH_MS)
            .cloned()
            .collect()
    }

    /// Usuwa z pamieci szumowe profile o niskiej liczbie probek oraz przeterminowane bufory tymczasowe.
    pub fn prune_low_signal_in_memory_profiles(&self, now_sec: i64) -> usize {
        const DAY_SEC: i64 = 24 * 3600;
        const THREE_DAYS_SEC: i64 = 72 * 3600;
        const PREV_MOVING_TTL_MS: i64 = 2 * 3600 * 1000;
        const BOOSTED_CITY_TTL_MS: i64 = 3600 * 1000;
        const SHRINK_THRESHOLD: usize = 1000;

        let should_prune = |p: &TrackedProfile| {
            let age_sec = now_sec.saturating_sub(p.updated_at);
            (p.sample_count <= 1 && age_sec > DAY_SEC)
                || (p.sample_count <= 2 && age_sec > THREE_DAYS_SEC)
        };

        let mut total_removed = 0usize;

        let before = self.hub_profiles.len();
        self.hub_profiles.retain(|_, p| !should_prune(p));
        let removed = before.saturating_sub(self.hub_profiles.len());
        if removed > SHRINK_THRESHOLD {
            self.hub_profiles.shrink_to_fit();
        }
        total_removed += removed;

        let before = self.cell_profiles.len();
        self.cell_profiles.retain(|_, p| !should_prune(p));
        let removed = before.saturating_sub(self.cell_profiles.len());
        if removed > SHRINK_THRESHOLD {
            self.cell_profiles.shrink_to_fit();
        }
        total_removed += removed;

        let before = self.line_dir_profiles.len();
        self.line_dir_profiles.retain(|_, p| !should_prune(p));
        let removed = before.saturating_sub(self.line_dir_profiles.len());
        if removed > SHRINK_THRESHOLD {
            self.line_dir_profiles.shrink_to_fit();
        }
        total_removed += removed;

        let now_ms = now_sec.saturating_mul(1000);
        let before = self.prev_moving_delay.len();
        self.prev_moving_delay
            .retain(|_, st| now_ms.saturating_sub(st.ts_ms) <= PREV_MOVING_TTL_MS);
        let removed = before.saturating_sub(self.prev_moving_delay.len());
        if removed > SHRINK_THRESHOLD {
            self.prev_moving_delay.shrink_to_fit();
        }
        total_removed += removed;

        let before = self.boosted_cities.len();
        self.boosted_cities
            .retain(|_, ts| now_ms.saturating_sub(*ts) <= BOOSTED_CITY_TTL_MS);
        let removed = before.saturating_sub(self.boosted_cities.len());
        if removed > SHRINK_THRESHOLD {
            self.boosted_cities.shrink_to_fit();
        }
        total_removed += removed;

        total_removed
    }

    pub fn active_city_count(&self, now_ms: i64) -> usize {
        self.cities
            .iter()
            .filter(|c| {
                now_ms - c.urban_updated_at <= MAX_VEHICLE_AGE_MS
                    || now_ms - c.rail_updated_at <= MAX_VEHICLE_AGE_MS
            })
            .count()
    }

    pub fn total_rail_trips_cached(&self) -> usize {
        self.rail_feed
            .read()
            .map(|g| g.by_trip_id.len())
            .unwrap_or(0)
    }

    pub fn historical_counts(&self) -> (usize, usize) {
        (self.line_profiles.len(), self.hub_profiles.len())
    }

    pub fn historical_rail_count(&self) -> usize {
        self.rail_profiles.len()
    }

    pub fn has_any_historical_profiles(&self) -> bool {
        !self.line_profiles.is_empty()
            || !self.hub_profiles.is_empty()
            || !self.rail_profiles.is_empty()
    }

    pub fn has_fresh_pdp_rail_data(&self, now_ms: i64, max_age_ms: i64) -> bool {
        self.rail_feed
            .read()
            .map(|g| g.source == "pdp_plk" && g.updated_at_ms > 0 && now_ms - g.updated_at_ms <= max_age_ms)
            .unwrap_or(false)
    }

    pub fn rail_etag(&self) -> String {
        self.rail_feed
            .read()
            .map(|g| g.etag.clone())
            .unwrap_or_default()
    }

    /// Zasilenie paczki pojazdow (miejskich lub kolei regionalnej) dla miasta.
    pub fn ingest_city_vehicles(
        &self,
        city: &str,
        raw_vehicles: Vec<VehicleSnapshot>,
        is_rail: bool,
        now_ms: i64,
    ) {
        let now_sec = now_ms / 1000;
        let current_min = now_sec / 60;
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);

        // Odfiltrowujemy zaszumione wspolrzedne i skrajne outliery opoznien.
        let max_delay = if is_rail {
            MAX_RAIL_DELAY_SEC
        } else {
            MAX_URBAN_DELAY_SEC
        };
        let mut clean: Vec<VehicleSnapshot> = Vec::with_capacity(raw_vehicles.len());
        for mut v in raw_vehicles {
            if !v.lat.is_finite() || !v.lon.is_finite() || (v.lat == 0.0 && v.lon == 0.0) {
                continue;
            }
            if v.timestamp_ms <= 0 || v.timestamp_ms > now_ms + 60_000 {
                v.timestamp_ms = now_ms;
            }
            if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                continue;
            }
            if let Some(d) = v.delay_sec {
                if d.abs() > max_delay {
                    v.delay_sec = None;
                }
            }
            clean.push(v);
        }

        let mut new_samples: Vec<WindowSample> = Vec::new();
        {
            let mut bucket = self.cities.entry(city.to_string()).or_default();
            // Czyszczenie mapy deduplikacji z wpisow starszych niz 30 min.
            if bucket.last_recorded_min.len() > 2500 {
                bucket
                    .last_recorded_min
                    .retain(|_, &mut m| current_min - m <= 30);
            }
            if bucket.hist_state.len() > 2500 {
                bucket
                    .hist_state
                    .retain(|_, st| now_ms - st.last_seen_ms <= 1_800_000);
            }

            for v in &clean {
                let line_upper = v.line.to_ascii_uppercase();
                if !line_upper.is_empty() && !v.mode.is_empty() {
                    self.line_modes
                        .insert((city.to_string(), line_upper.clone()), v.mode.clone());
                }

                // Zjazdy do zajezdni i przejazdy techniczne nie sa ruchem pasazerskim:
                // pomijamy je w oknie live, profilach historycznych, wezlach i anomaliach.
                if !is_rail && is_depot_or_out_of_service(v) {
                    continue;
                }

                let Some(delay_sec) = v.delay_sec else {
                    continue;
                };
                let dedup_key = format!("{}:{}", if is_rail { "R" } else { "U" }, v.vehicle_id);
                let prev_min = bucket.last_recorded_min.get(&dedup_key).copied();
                if prev_min == Some(current_min) {
                    continue;
                }
                bucket.last_recorded_min.insert(dedup_key.clone(), current_min);

                // Na ostatnim przystanku (1 przystanek przed koncem) stale rosnace opoznienie po zakonczeniu kursu
                // nie moze zatruwac profili historycznych linii ani wezlow.
                let final_stop_only = !is_rail && is_final_stop_only(v);
                if final_stop_only && delay_sec >= STALE_FINAL_STOP_DELAY_SEC {
                    continue;
                }

                // Anti-bias: stojacy pojazd (< 40 m) trafia do historii max co 5 min,
                // a po > 10 min postoju z delay <= 30 s lub postoju na koncowce jest pomijany.
                let record_history = match bucket.hist_state.get_mut(&dedup_key) {
                    Some(st) => {
                        let moved =
                            distance_meters_approx(st.last_lat, st.last_lon, v.lat, v.lon);
                        st.last_seen_ms = now_ms;
                        if moved >= HIST_STATIONARY_RADIUS_M {
                            st.last_lat = v.lat;
                            st.last_lon = v.lon;
                            st.stationary_since_ms = now_ms;
                            st.last_recorded_ms = now_ms;
                            true
                        } else {
                            let stationary_ms = now_ms - st.stationary_since_ms;
                            if (final_stop_only && stationary_ms >= STALL_MIN_MS)
                                || (stationary_ms > HIST_TERMINUS_MIN_MS
                                    && delay_sec <= HIST_TERMINUS_MAX_DELAY_SEC)
                            {
                                false
                            } else if now_ms - st.last_recorded_ms >= HIST_STATIONARY_THROTTLE_MS {
                                st.last_recorded_ms = now_ms;
                                true
                            } else {
                                false
                            }
                        }
                    }
                    None => {
                        bucket.hist_state.insert(
                            dedup_key,
                            VehicleHistState {
                                last_lat: v.lat,
                                last_lon: v.lon,
                                stationary_since_ms: now_ms,
                                last_recorded_ms: now_ms,
                                last_seen_ms: now_ms,
                            },
                        );
                        true
                    }
                };

                // Kalibracja wygasania opoznien (half-life) z dala od zajezdni i koncowek.
                if !final_stop_only {
                    self.record_calibration_sample(city, &v.vehicle_id, &v.mode, v.lat, v.lon, delay_sec, now_ms);
                }

                let (cell_lat, cell_lon) = cell_coords(v.lat, v.lon);
                let (hub_key, hub_name) = hub_from_vehicle(v);
                let (direction_key, direction_name) = direction_from_vehicle(v);

                new_samples.push(WindowSample {
                    ts_sec: now_sec,
                    line: line_upper,
                    mode: v.mode.clone(),
                    delay_sec,
                    lat: v.lat,
                    lon: v.lon,
                    cell_lat,
                    cell_lon,
                    hub_key,
                    hub_name,
                    direction_key,
                    direction_name,
                    record_history,
                });
            }

            if is_rail {
                bucket.rail = clean;
                bucket.rail_updated_at = now_ms;
            } else {
                // Aktualizacja stanu ruchu kazdego pojazdu miejskiego pod detektor zatorow.
                if bucket.motion.len() > 2500 {
                    bucket
                        .motion
                        .retain(|_, st| now_ms - st.last_seen_ms <= 600_000);
                }
                if bucket.prev_bottleneck.len() > 2500 {
                    bucket
                        .prev_bottleneck
                        .retain(|_, st| now_ms - st.ts_ms <= BOTTLENECK_MAX_DT_MS * 2);
                }
                for v in &clean {
                    let entry = bucket.motion.entry(v.vehicle_id.clone()).or_insert(
                        VehicleMotionState {
                            anchor_lat: v.lat,
                            anchor_lon: v.lon,
                            stationary_since_ms: now_ms,
                            last_seen_ms: now_ms,
                        },
                    );
                    let moved = distance_meters_approx(entry.anchor_lat, entry.anchor_lon, v.lat, v.lon);
                    if moved >= STATIONARY_RADIUS_M {
                        entry.anchor_lat = v.lat;
                        entry.anchor_lon = v.lon;
                        entry.stationary_since_ms = now_ms;
                    }
                    entry.last_seen_ms = now_ms;

                    // Pomiar przyrostu opoznienia na odcinkach z wykluczeniem zajezdni i koncowek.
                    if is_depot_or_out_of_service(v) || is_final_stop_only(v) {
                        bucket.prev_bottleneck.remove(&v.vehicle_id);
                        continue;
                    }
                    let Some(delay_sec) = v.delay_sec else {
                        continue;
                    };
                    let line_upper = v.line.to_ascii_uppercase();
                    let headsign_norm = v
                        .headsign
                        .as_deref()
                        .map(normalize_hub_name)
                        .filter(|s| !s.is_empty());
                    let cur_stop = v
                        .current_stop
                        .as_deref()
                        .filter(|s| !is_depot_label(s))
                        .map(clean_hub_display_name)
                        .filter(|s| !s.is_empty());
                    let next_stop = v
                        .next_stop
                        .as_deref()
                        .filter(|s| !is_depot_label(s))
                        .map(clean_hub_display_name)
                        .filter(|s| !s.is_empty());

                    let next_state = PrevBottleneckState {
                        lat: v.lat,
                        lon: v.lon,
                        delay_sec,
                        ts_ms: now_ms,
                        line: line_upper.clone(),
                        headsign_norm: headsign_norm.clone(),
                        current_stop: cur_stop.clone(),
                    };

                    if let Some(prev) = bucket.prev_bottleneck.get(&v.vehicle_id).cloned() {
                        let dt_ms = now_ms - prev.ts_ms;
                        if dt_ms < BOTTLENECK_MIN_DT_MS {
                            continue;
                        }
                        if dt_ms <= BOTTLENECK_MAX_DT_MS
                            && prev.line == line_upper
                            && prev.headsign_norm == headsign_norm
                        {
                            let gain_sec = delay_sec - prev.delay_sec;
                            let moved_m = distance_meters_approx(prev.lat, prev.lon, v.lat, v.lon);
                            let is_reset = !(BOTTLENECK_MIN_GAIN_SEC..=BOTTLENECK_MAX_GAIN_SEC)
                                .contains(&gain_sec)
                                || (prev.delay_sec > 1800 && delay_sec < 120);
                            let is_idle_terminus =
                                moved_m < STATIONARY_RADIUS_M && prev.delay_sec <= 30 && delay_sec <= 30;
                            if !is_reset && !is_idle_terminus {
                                let (seg_key, label, from_stop, to_stop) =
                                    resolve_bottleneck_segment(
                                        prev.current_stop.as_deref(),
                                        cur_stop.as_deref(),
                                        next_stop.as_deref(),
                                        v.lat,
                                        v.lon,
                                    );
                                let (cell_lat, cell_lon) = cell_coords(v.lat, v.lon);
                                let stalled = moved_m < STATIONARY_RADIUS_M
                                    && delay_sec >= 90
                                    && (v.upcoming_stops.is_empty() || v.upcoming_stops.len() >= 2);
                                bucket.bottleneck_samples.push_back(BottleneckSample {
                                    ts_sec: now_sec,
                                    vehicle_id: v.vehicle_id.clone(),
                                    seg_key,
                                    label,
                                    from_stop,
                                    to_stop,
                                    lat: v.lat,
                                    lon: v.lon,
                                    cell_lat,
                                    cell_lon,
                                    line: line_upper,
                                    mode: v.mode.clone(),
                                    gain_sec,
                                    delay_sec,
                                    stalled,
                                });
                            }
                        }
                    }
                    bucket.prev_bottleneck.insert(v.vehicle_id.clone(), next_state);
                }
                let bn_cutoff = now_sec - BOTTLENECK_WINDOW_SECS;
                while let Some(front) = bucket.bottleneck_samples.front() {
                    if front.ts_sec < bn_cutoff {
                        bucket.bottleneck_samples.pop_front();
                    } else {
                        break;
                    }
                }
                bucket.urban = clean;
                bucket.urban_updated_at = now_ms;
            }
        }

        if !is_rail {
            self.recompute_anomalies(city, now_ms);
        }

        if new_samples.is_empty() {
            return;
        }

        // Dopisanie do przesuwnego okna w RAM.
        {
            let mut win = self.windows.entry(city.to_string()).or_default();
            for s in &new_samples {
                win.push_back(s.clone());
            }
            let cutoff = now_sec - FULL_WINDOW_SECS;
            while let Some(front) = win.front() {
                if front.ts_sec < cutoff {
                    win.pop_front();
                } else {
                    break;
                }
            }
        }

        // Aktualizacja profili historycznych w RAM + dopisanie do batcha SQLite (z filtrem anti-bias).
        let mut batch = self.pending_batch.lock().unwrap_or_else(|e| e.into_inner());
        for s in new_samples {
            if !s.record_history {
                continue;
            }
            let pos_delay = (s.delay_sec.max(0)) as f64;
            let is_late = s.delay_sec >= LATE_THRESHOLD_SEC;

            let line_key = (
                city.to_string(),
                s.line.clone(),
                day_type.clone(),
                hour_bucket,
            );
            update_in_memory_profile(&self.line_profiles, line_key, pos_delay, is_late);
            batch.lines.push(LineProfileDelta {
                city: city.to_string(),
                line: s.line.clone(),
                day_type: day_type.clone(),
                hour_bucket,
                delay_sec: pos_delay,
                is_late,
            });

            if let (Some(dkey), Some(dname)) = (s.direction_key.clone(), s.direction_name.clone()) {
                let dir_key = (
                    city.to_string(),
                    s.line.clone(),
                    dkey.clone(),
                    day_type.clone(),
                    hour_bucket,
                );
                update_in_memory_tracked_profile(
                    &self.line_dir_profiles,
                    dir_key,
                    pos_delay,
                    is_late,
                    s.ts_sec,
                );
                self.line_dir_meta
                    .insert((city.to_string(), s.line.clone(), dkey.clone()), dname.clone());
                batch.line_dirs.push(LineDirProfileDelta {
                    city: city.to_string(),
                    line: s.line.clone(),
                    direction_key: dkey,
                    direction_name: dname,
                    day_type: day_type.clone(),
                    hour_bucket,
                    delay_sec: pos_delay,
                    is_late,
                });
            }

            if let (Some(hkey), Some(hname)) = (s.hub_key.clone(), s.hub_name.clone()) {
                let display_name = clean_hub_display_name(&hname);
                let hub_key = (city.to_string(), hkey.clone(), day_type.clone(), hour_bucket);
                update_in_memory_tracked_profile(
                    &self.hub_profiles,
                    hub_key,
                    pos_delay,
                    is_late,
                    s.ts_sec,
                );
                self.hub_meta
                    .entry((city.to_string(), hkey.clone()))
                    .and_modify(|(name, lat, lon)| {
                        *name = display_name.clone();
                        *lat = 0.9 * *lat + 0.1 * s.lat;
                        *lon = 0.9 * *lon + 0.1 * s.lon;
                    })
                    .or_insert_with(|| (display_name.clone(), s.lat, s.lon));
                batch.hubs.push(HubProfileDelta {
                    city: city.to_string(),
                    hub_key: hkey,
                    hub_name: display_name,
                    lat: s.lat,
                    lon: s.lon,
                    day_type: day_type.clone(),
                    hour_bucket,
                    delay_sec: pos_delay,
                    is_late,
                });
            }

            let cell_key = (
                city.to_string(),
                s.cell_lat,
                s.cell_lon,
                day_type.clone(),
                hour_bucket,
            );
            update_in_memory_tracked_profile(
                &self.cell_profiles,
                cell_key,
                pos_delay,
                is_late,
                s.ts_sec,
            );
            batch.cells.push(CellProfileDelta {
                city: city.to_string(),
                cell_lat: s.cell_lat,
                cell_lon: s.cell_lon,
                day_type: day_type.clone(),
                hour_bucket,
                delay_sec: pos_delay,
                is_late,
            });

            if batch.observations.len() < MAX_OBSERVATIONS_PER_BATCH {
                batch.observations.push(ObservationRecord {
                    ts_sec: s.ts_sec,
                    city: city.to_string(),
                    line: s.line,
                    hub_key: s.hub_key,
                    cell_lat: s.cell_lat,
                    cell_lon: s.cell_lon,
                    delay_sec: s.delay_sec,
                });
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn ingest_rail_updates(
        &self,
        by_trip_id: HashMap<String, RailTripLive>,
        by_number: HashMap<String, Vec<RailTripLive>>,
        timestamp_iso: String,
        etag: String,
        source: &str,
        is_incremental: bool,
        now_ms: i64,
    ) {
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);
        {
            let mut batch = self.pending_batch.lock().unwrap_or_else(|e| e.into_inner());
            let mut seen = HashSet::new();
            for trip in by_trip_id.values() {
                if !seen.insert(trip.trip_id.clone()) {
                    continue;
                }
                let agency = trip.agency.trim().to_ascii_uppercase();
                let agency = if agency.is_empty() {
                    "PLK".to_string()
                } else {
                    agency
                };
                let train_key = trip
                    .numbers
                    .first()
                    .cloned()
                    .unwrap_or_else(|| trip.trip_id.clone());
                let pos_delay = trip.delay_sec.clamp(0, MAX_RAIL_DELAY_SEC) as f64;
                let is_late = trip.delay_sec >= 300;
                let cancelled = trip.cancelled;

                // Profil konkretnego pociagu.
                update_in_memory_rail_profile(
                    &self.rail_profiles,
                    (agency.clone(), train_key.clone(), day_type.clone(), hour_bucket),
                    pos_delay,
                    is_late,
                    cancelled,
                );
                batch.rails.push(RailProfileDelta {
                    agency: agency.clone(),
                    train_key,
                    day_type: day_type.clone(),
                    hour_bucket,
                    delay_sec: pos_delay,
                    is_late,
                    cancelled,
                });

                // Zbiorczy profil przewoznika (bazowa norma per przewoznik i godzina).
                update_in_memory_rail_profile(
                    &self.rail_profiles,
                    (agency.clone(), "*".to_string(), day_type.clone(), hour_bucket),
                    pos_delay,
                    is_late,
                    cancelled,
                );
                batch.rails.push(RailProfileDelta {
                    agency,
                    train_key: "*".to_string(),
                    day_type: day_type.clone(),
                    hour_bucket,
                    delay_sec: pos_delay,
                    is_late,
                    cancelled,
                });
            }
        }

        if let Ok(mut guard) = self.rail_feed.write() {
            guard.updated_at_ms = now_ms;
            guard.timestamp_iso = timestamp_iso;
            guard.etag = etag;
            if is_incremental && guard.source == source {
                for (k, v) in by_trip_id {
                    guard.by_trip_id.insert(k, v);
                }
                // Odbudowujemy indeks po numerze z unikalnych kursow, zeby nie dublowac wpisow.
                let mut rebuilt_by_num: HashMap<String, Vec<RailTripLive>> = HashMap::new();
                let mut seen_ids = HashSet::new();
                for trip in guard.by_trip_id.values() {
                    if !seen_ids.insert(trip.trip_id.clone()) {
                        continue;
                    }
                    for num in &trip.numbers {
                        rebuilt_by_num
                            .entry(num.clone())
                            .or_default()
                            .push(trip.clone());
                    }
                }
                guard.by_number = rebuilt_by_num;
            } else {
                guard.by_trip_id = by_trip_id;
                guard.by_number = by_number;
            }
            guard.source = source.to_string();
        }
    }

    pub fn ingest_rail_disruptions(&self, disruptions: Vec<RailDisruption>, now_ms: i64) {
        if let Ok(mut guard) = self.rail_disruptions.write() {
            *guard = (now_ms, disruptions);
        }
    }

    pub fn drain_persistence_batch(&self) -> PersistenceBatch {
        let mut guard = self.pending_batch.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    }

    /// Zwraca pojazdy dla miasta, z szybkim filtrowaniem viewportu (bbox), linii i trybu.
    #[allow(clippy::too_many_arguments)]
    pub fn query_vehicles(
        &self,
        city: &str,
        bbox: Option<Bbox>,
        modes: Option<&HashSet<String>>,
        line: Option<&str>,
        include_rail: bool,
        since_ms: Option<i64>,
        now_ms: i64,
        boost_ttl_secs: u64,
    ) -> VehiclesResponse {
        self.mark_city_demand(city, now_ms);
        let expanded_bbox = bbox.map(|b| b.expanded(0.18));
        let line_norm = line.map(|l| l.trim().to_ascii_uppercase());

        let filter_fn = |v: &VehicleSnapshot| -> bool {
            if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                return false;
            }
            if let Some(since) = since_ms {
                if v.timestamp_ms <= since {
                    return false;
                }
            }
            if let Some(b) = expanded_bbox {
                if !b.contains(v.lat, v.lon) {
                    return false;
                }
            }
            if let Some(ref mset) = modes {
                if !mset.contains(&v.mode) {
                    return false;
                }
            }
            if let Some(ref want) = line_norm {
                if v.line.to_ascii_uppercase() != *want {
                    return false;
                }
            }
            true
        };

        let (vehicles, rail_vehicles, total_in_city, updated_at) =
            if let Some(bucket) = self.cities.get(city) {
                let total = bucket.urban.len() + if include_rail { bucket.rail.len() } else { 0 };
                let urban: Vec<VehicleSnapshot> =
                    bucket.urban.iter().filter(|v| filter_fn(v)).cloned().collect();
                let rail: Vec<VehicleSnapshot> = if include_rail {
                    bucket.rail.iter().filter(|v| filter_fn(v)).cloned().collect()
                } else {
                    Vec::new()
                };
                let upd = bucket.urban_updated_at.max(bucket.rail_updated_at);
                (urban, rail, total, upd)
            } else {
                (Vec::new(), Vec::new(), 0, 0)
            };

        VehiclesResponse {
            city: city.to_string(),
            updated_at,
            count: vehicles.len() + rail_vehicles.len(),
            total_in_city,
            boosted: self.is_city_boosted(city, now_ms, boost_ttl_secs),
            vehicles,
            rail_vehicles,
        }
    }

    /// Buduje warstwe stref opoznien (heatmapa M3 Expressive) oraz goracych wezlow komunikacyjnych.
    pub fn query_heatmap(&self, city: &str, bbox: Option<Bbox>, now_ms: i64) -> HeatmapResponse {
        self.mark_city_demand(city, now_ms);
        self.compute_heatmap(city, bbox, now_ms)
    }

    fn compute_heatmap(&self, city: &str, bbox: Option<Bbox>, now_ms: i64) -> HeatmapResponse {
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);
        let now_sec = now_ms / 1000;
        let live_cutoff = now_sec - LIVE_WINDOW_SECS;

        struct CellAcc {
            sum_lat: f64,
            sum_lon: f64,
            delays: Vec<i32>,
            delayed_count: u32,
            lines: HashMap<String, u32>,
            hub_votes: HashMap<String, (String, u32)>,
        }

        struct HubAcc {
            name: String,
            sum_lat: f64,
            sum_lon: f64,
            delays: Vec<i32>,
            delayed_count: u32,
            lines: HashMap<String, u32>,
        }

        let mut cells: HashMap<(i32, i32), CellAcc> = HashMap::new();
        let mut hubs: HashMap<String, HubAcc> = HashMap::new();
        let mut all_delays: Vec<i32> = Vec::new();
        let mut delayed_vehicles_total: u32 = 0;
        let mut active_vehicles_total: u32 = 0;

        // Bazujemy najpierw na biezacych swiezych pojazdach (najbardziej aktualny stan mapy).
        if let Some(bucket) = self.cities.get(city) {
            for v in bucket.urban.iter().chain(bucket.rail.iter()) {
                if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                    continue;
                }
                active_vehicles_total += 1;
                let Some(delay) = v.delay_sec else {
                    continue;
                };
                let pos_delay = delay.max(0);
                all_delays.push(pos_delay);
                if delay >= LATE_THRESHOLD_SEC {
                    delayed_vehicles_total += 1;
                }

                if let Some(b) = bbox {
                    if !b.expanded(0.15).contains(v.lat, v.lon) {
                        continue;
                    }
                }

                let (clat, clon) = cell_coords(v.lat, v.lon);
                let cell = cells.entry((clat, clon)).or_insert_with(|| CellAcc {
                    sum_lat: 0.0,
                    sum_lon: 0.0,
                    delays: Vec::new(),
                    delayed_count: 0,
                    lines: HashMap::new(),
                    hub_votes: HashMap::new(),
                });
                cell.sum_lat += v.lat;
                cell.sum_lon += v.lon;
                cell.delays.push(pos_delay);
                if delay >= LATE_THRESHOLD_SEC {
                    cell.delayed_count += 1;
                    *cell.lines.entry(v.line.to_ascii_uppercase()).or_insert(0) += 1;
                }

                if let (Some(hkey), Some(hname)) = hub_from_vehicle(v) {
                    let vote = cell
                        .hub_votes
                        .entry(hkey.clone())
                        .or_insert_with(|| (hname.clone(), 0));
                    vote.1 += 1;

                    // Ostatni przystanek kursu (zgodny z headsign albo bez niego) to petla, nie wezel.
                    if v.is_rail || !is_final_stop_only(v) {
                        let hub = hubs.entry(hkey).or_insert_with(|| HubAcc {
                            name: hname,
                            sum_lat: 0.0,
                            sum_lon: 0.0,
                            delays: Vec::new(),
                            delayed_count: 0,
                            lines: HashMap::new(),
                        });
                        hub.sum_lat += v.lat;
                        hub.sum_lon += v.lon;
                        hub.delays.push(pos_delay);
                        if delay >= LATE_THRESHOLD_SEC {
                            hub.delayed_count += 1;
                            *hub.lines.entry(v.line.to_ascii_uppercase()).or_insert(0) += 1;
                        }
                    }
                }
            }
        }

        // Gdy miasto ma malo biezacych pojazdow w kadrze (np. noc lub przerwa miedzy pollami),
        // wzbogacamy strefy z 10-minutowego okna przesuwnego.
        if cells.is_empty() {
            if let Some(win) = self.windows.get(city) {
                for s in win.iter().filter(|s| s.ts_sec >= live_cutoff) {
                    if let Some(b) = bbox {
                        if !b.expanded(0.15).contains(s.lat, s.lon) {
                            continue;
                        }
                    }
                    let pos_delay = s.delay_sec.max(0);
                    let cell = cells
                        .entry((s.cell_lat, s.cell_lon))
                        .or_insert_with(|| CellAcc {
                            sum_lat: 0.0,
                            sum_lon: 0.0,
                            delays: Vec::new(),
                            delayed_count: 0,
                            lines: HashMap::new(),
                            hub_votes: HashMap::new(),
                        });
                    cell.sum_lat += s.lat;
                    cell.sum_lon += s.lon;
                    cell.delays.push(pos_delay);
                    if s.delay_sec >= LATE_THRESHOLD_SEC {
                        cell.delayed_count += 1;
                        *cell.lines.entry(s.line.clone()).or_insert(0) += 1;
                    }
                }
            }
        }

        let mut zones: Vec<HeatmapZone> = Vec::new();
        for ((clat, clon), mut acc) in cells {
            let n = acc.delays.len() as u32;
            if n == 0 {
                continue;
            }
            let avg = rounded_mean(&acc.delays);
            acc.delays.sort_unstable();
            let max_d = *acc.delays.last().unwrap_or(&0);
            let p90 = percentile_sorted(&acc.delays, 0.90);

            // Pomijamy strefy bez realnego opoznien (szum ponizej 2 min).
            if avg < 120 && max_d < 240 {
                continue;
            }
            let delay_factor = ((avg as f32 - 90.0) / 510.0).clamp(0.0, 1.0);
            let corroboration = if acc.lines.len() >= 2 || acc.delayed_count >= 2 {
                1.0_f32
            } else if max_d >= 360 {
                0.72_f32
            } else {
                0.42_f32
            };
            let intensity = (delay_factor * corroboration).clamp(0.15, 1.0);
            let severity = classify_severity(avg, p90, acc.delayed_count);
            if severity == "normal" {
                continue;
            }

            let top_lines = top_line_names(acc.lines, 5);

            let hub_name = acc
                .hub_votes
                .into_values()
                .max_by_key(|(_, count)| *count)
                .map(|(name, _)| name);

            let typical = self
                .cell_profiles
                .get(&(city.to_string(), clat, clon, day_type.clone(), hour_bucket))
                .filter(|p| p.sample_count >= 10)
                .map(|p| p.shrunk_delay_sec().round() as i32);

            zones.push(HeatmapZone {
                id: format!("cell:{clat}:{clon}"),
                lat: acc.sum_lat / n as f64,
                lon: acc.sum_lon / n as f64,
                radius_m: if severity == "severe" { 420 } else { 320 },
                avg_delay_sec: avg,
                max_delay_sec: max_d,
                p90_delay_sec: p90,
                intensity: (intensity * 100.0).round() / 100.0,
                severity: severity.to_string(),
                vehicle_count: n,
                delayed_count: acc.delayed_count,
                top_lines,
                hub_name,
                typical_delay_sec: typical,
            });
        }

        zones.sort_by(|a, b| {
            b.intensity
                .total_cmp(&a.intensity)
                .then_with(|| b.avg_delay_sec.cmp(&a.avg_delay_sec))
        });
        zones.truncate(120);

        let mut hub_list: Vec<HubDelaySummary> = Vec::new();
        for (hkey, mut acc) in hubs {
            let n = acc.delays.len() as u32;
            if n == 0 {
                continue;
            }
            let avg = rounded_mean(&acc.delays);
            acc.delays.sort_unstable();
            let max_d = *acc.delays.last().unwrap_or(&0);
            let p90 = percentile_sorted(&acc.delays, 0.90);
            let severity = classify_severity(avg, p90, acc.delayed_count);
            if severity == "normal" {
                continue;
            }

            let typical = self
                .hub_profiles
                .get(&(city.to_string(), hkey.clone(), day_type.clone(), hour_bucket))
                .filter(|p| p.sample_count >= 10)
                .map(|p| p.shrunk_delay_sec().round() as i32);
            let delta = typical.map(|t| avg - t);

            let top_lines = top_line_names(acc.lines, 6);

            hub_list.push(HubDelaySummary {
                id: format!("hub:{hkey}"),
                name: acc.name,
                lat: acc.sum_lat / n as f64,
                lon: acc.sum_lon / n as f64,
                avg_delay_sec: avg,
                p90_delay_sec: p90,
                max_delay_sec: max_d,
                vehicle_count: n,
                delayed_count: acc.delayed_count,
                severity: severity.to_string(),
                top_lines,
                typical_delay_sec: typical,
                delta_vs_typical_sec: delta,
            });
        }

        hub_list.sort_by(|a, b| {
            b.avg_delay_sec
                .cmp(&a.avg_delay_sec)
                .then_with(|| b.delayed_count.cmp(&a.delayed_count))
        });
        hub_list.truncate(24);

        all_delays.sort_unstable();
        let city_avg = rounded_mean(&all_delays);
        let city_p90 = percentile_sorted(&all_delays, 0.90);
        let hottest_hub = hub_list.first().map(|h| h.name.clone());

        HeatmapResponse {
            city: city.to_string(),
            updated_at: now_ms,
            zones,
            hubs: hub_list,
            summary: HeatmapCitySummary {
                active_vehicles: active_vehicles_total,
                delayed_vehicles: delayed_vehicles_total,
                avg_delay_sec: city_avg,
                p90_delay_sec: city_p90,
                hottest_hub,
                updated_at: now_ms,
            },
        }
    }

    /// Statystyki opoznien per linia (live + trend + historia + estymacja dla pojazdow bez GPS).
    pub fn query_lines(
        &self,
        city: &str,
        filter_lines: Option<&HashSet<String>>,
        now_ms: i64,
    ) -> LinesDelayResponse {
        self.mark_city_demand(city, now_ms);
        self.compute_lines(city, filter_lines, now_ms)
    }

    fn compute_lines(
        &self,
        city: &str,
        filter_lines: Option<&HashSet<String>>,
        now_ms: i64,
    ) -> LinesDelayResponse {
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);
        let now_sec = now_ms / 1000;
        let current_cutoff = now_sec - LIVE_WINDOW_SECS;

        struct LineLiveAcc {
            mode: String,
            current: Vec<i32>,
            previous: Vec<i32>,
            active_vehicles: u32,
        }

        let mut map: HashMap<String, LineLiveAcc> = HashMap::new();

        if let Some(bucket) = self.cities.get(city) {
            for v in bucket.urban.iter().chain(bucket.rail.iter()) {
                if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                    continue;
                }
                let line = v.line.to_ascii_uppercase();
                if let Some(f) = filter_lines {
                    if !f.contains(&line) {
                        continue;
                    }
                }
                let entry = map.entry(line).or_insert_with(|| LineLiveAcc {
                    mode: v.mode.clone(),
                    current: Vec::new(),
                    previous: Vec::new(),
                    active_vehicles: 0,
                });
                entry.active_vehicles += 1;
            }
        }

        if let Some(win) = self.windows.get(city) {
            // Od najnowszych probek, zeby limit 40 obcinal stare, a nie najswiezsze.
            for s in win.iter().rev() {
                if let Some(f) = filter_lines {
                    if !f.contains(&s.line) {
                        continue;
                    }
                }
                let entry = map.entry(s.line.clone()).or_insert_with(|| LineLiveAcc {
                    mode: s.mode.clone(),
                    current: Vec::new(),
                    previous: Vec::new(),
                    active_vehicles: 0,
                });
                if s.ts_sec >= current_cutoff {
                    if entry.current.len() < 40 {
                        entry.current.push(s.delay_sec.max(0));
                    }
                } else {
                    entry.previous.push(s.delay_sec.max(0));
                }
            }
        }

        // Uwzględniamy rowniez linie znane z historii, jesli pytano o konkretne linie bez live GPS.
        if let Some(f) = filter_lines {
            for l in f {
                map.entry(l.clone()).or_insert_with(|| LineLiveAcc {
                    mode: "bus".to_string(),
                    current: Vec::new(),
                    previous: Vec::new(),
                    active_vehicles: 0,
                });
            }
        }

        let mut lines: Vec<LineDelaySummary> = Vec::with_capacity(map.len());
        for (line, mut acc) in map {
            let hist = self
                .line_profiles
                .get(&(city.to_string(), line.clone(), day_type.clone(), hour_bucket))
                .map(|r| r.clone());
            let typical = hist
                .as_ref()
                .filter(|p| p.sample_count >= 10)
                .map(|p| p.shrunk_delay_sec().round() as i32);

            acc.current.sort_unstable();
            let curr_n = acc.current.len();
            let avg = if curr_n > 0 {
                rounded_mean(&acc.current)
            } else {
                typical.unwrap_or(0)
            };
            let median = if curr_n > 0 {
                percentile_sorted(&acc.current, 0.50)
            } else {
                typical.unwrap_or(0)
            };
            let p90 = if curr_n > 0 {
                percentile_sorted(&acc.current, 0.90)
            } else {
                hist.as_ref()
                    .map(|p| p.p90_delay_sec.round() as i32)
                    .unwrap_or(0)
            };
            let delayed_ratio = if curr_n > 0 {
                acc.current.iter().filter(|&&d| d >= LATE_THRESHOLD_SEC).count() as f32
                    / curr_n as f32
            } else {
                hist.as_ref().map(|p| p.late_rate as f32).unwrap_or(0.0)
            };

            let trend = if !acc.previous.is_empty() && curr_n > 0 {
                let prev_avg = acc.previous.iter().map(|&d| d as f64).sum::<f64>()
                    / acc.previous.len() as f64;
                let diff = (avg as f64) - prev_avg;
                if diff >= 60.0 {
                    "rising"
                } else if diff <= -60.0 {
                    "falling"
                } else {
                    "stable"
                }
            } else {
                "stable"
            };

            // Wyznaczenie estymacji dla pojazdow tej linii bez nadajnika GPS.
            let (est_delay, est_conf) =
                compute_line_untracked_estimate(acc.active_vehicles, median, hist.as_ref());
            let weather_mult = self.weather_buffer_multiplier(city, now_ms);
            let buffer = compute_transfer_buffer_with_weather(p90, est_delay, weather_mult);

            lines.push(LineDelaySummary {
                line,
                mode: acc.mode,
                active_vehicles: acc.active_vehicles,
                avg_delay_sec: avg,
                median_delay_sec: median,
                p90_delay_sec: p90,
                delayed_ratio: (delayed_ratio * 100.0).round() / 100.0,
                trend: trend.to_string(),
                typical_delay_sec: typical,
                estimated_untracked_delay_sec: est_delay,
                estimate_confidence: (est_conf * 100.0).round() / 100.0,
                recommended_transfer_buffer_sec: buffer,
            });
        }

        lines.sort_by(|a, b| {
            b.avg_delay_sec
                .cmp(&a.avg_delay_sec)
                .then_with(|| a.line.cmp(&b.line))
        });

        LinesDelayResponse {
            city: city.to_string(),
            updated_at: now_ms,
            day_type,
            hour_bucket,
            lines,
        }
    }

    pub fn query_hubs(
        &self,
        city: &str,
        limit: usize,
        min_delay_sec: i32,
        now_ms: i64,
    ) -> HubsDelayResponse {
        let hm = self.query_heatmap(city, None, now_ms);
        let hubs = hm
            .hubs
            .into_iter()
            .filter(|h| h.avg_delay_sec >= min_delay_sec)
            .take(limit.clamp(1, 100))
            .collect();
        HubsDelayResponse {
            city: city.to_string(),
            updated_at: now_ms,
            hubs,
        }
    }

    /// Batchowa estymacja i dopasowanie live dla trasy lub udostepnionego polaczenia.
    pub fn estimate_legs(
        &self,
        req: &DelayEstimateRequest,
        now_ms: i64,
    ) -> DelayEstimateResponse {
        self.mark_city_demand(&req.city, now_ms);
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);
        // Jesli zapytanie dotyczy innej daty niz dzisiaj (Europe/Warsaw), nie przypisujemy dzisiejszego GPS.
        let today = warsaw_datetime(now_ms);
        let today_str = format!(
            "{:04}-{:02}-{:02}",
            today.year(),
            today.month(),
            today.day()
        );
        let is_other_day = req
            .date
            .as_deref()
            .map(|d| !d.trim().is_empty() && d.trim() != today_str)
            .unwrap_or(false);
        if is_other_day {
            let legs = req
                .legs
                .iter()
                .map(|leg| DelayEstimateLegOutput {
                    id: leg.id.clone(),
                    status: "scheduled".to_string(),
                    delay_sec: 0,
                    arrival_delay_sec: None,
                    confidence: 0.0,
                    source: "none".to_string(),
                    line_avg_delay_sec: None,
                    hub_avg_delay_sec: None,
                    typical_delay_sec: leg
                        .line
                        .as_deref()
                        .and_then(|l| {
                            self.lookup_typical_line_delay(
                                &req.city,
                                &l.trim().to_ascii_uppercase(),
                                &day_type,
                                hour_bucket,
                            )
                        }),
                    recommended_transfer_buffer_sec: 0,
                    cancelled: false,
                    detour: false,
                    platform: None,
                    track: None,
                    vehicle: None,
                })
                .collect();
            return DelayEstimateResponse {
                city: req.city.clone(),
                updated_at: now_ms,
                legs,
            };
        }
        let heatmap = self.query_heatmap(&req.city, None, now_ms);
        let hubs_by_key = index_hubs_by_key(&heatmap.hubs);

        let mut results = Vec::with_capacity(req.legs.len());
        for leg in &req.legs {
            results.push(self.estimate_single_leg(
                &req.city,
                leg,
                &day_type,
                hour_bucket,
                &hubs_by_key,
                &heatmap.zones,
                now_ms,
            ));
        }

        DelayEstimateResponse {
            city: req.city.clone(),
            updated_at: now_ms,
            legs: results,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn estimate_single_leg(
        &self,
        city: &str,
        leg: &DelayEstimateLegInput,
        day_type: &str,
        hour_bucket: u8,
        hubs_by_key: &HashMap<String, &HubDelaySummary>,
        zones: &[HeatmapZone],
        now_ms: i64,
    ) -> DelayEstimateLegOutput {
        if leg.mode == "walk" {
            return DelayEstimateLegOutput {
                id: leg.id.clone(),
                status: "scheduled".to_string(),
                delay_sec: 0,
                arrival_delay_sec: None,
                confidence: 1.0,
                source: "none".to_string(),
                line_avg_delay_sec: None,
                hub_avg_delay_sec: None,
                typical_delay_sec: None,
                recommended_transfer_buffer_sec: 0,
                cancelled: false,
                detour: false,
                platform: None,
                track: None,
                vehicle: None,
            };
        }

        // 1. Pociagi: sprawdzamy bezposredni feed PKP PLK (perony, tory, odwolania, opoznienia).
        if leg.mode == "train" {
            if let Some(plk_out) = self.match_plk_leg(leg) {
                return plk_out;
            }
        }

        let line_upper = leg
            .line
            .as_deref()
            .map(|l| l.trim().to_ascii_uppercase())
            .filter(|l| !l.is_empty());
        let train_number = leg
            .train_number
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty());

        // 2. Bezposrednie dopasowanie konkretnego pojazdu GPS (miejskie + kolej regionalna).
        let mut peer_delays: Vec<(i32, f64)> = Vec::new();
        let mut exact_vehicle: Option<&VehicleSnapshot> = None;
        let bucket_ref = self.cities.get(city);

        if let (Some(bucket), Some(ref want_line)) = (bucket_ref.as_ref(), &line_upper) {
            let candidates = if leg.mode == "train" {
                bucket.rail.as_slice()
            } else {
                bucket.urban.as_slice()
            };
            let want_dir = leg.direction.as_deref().map(normalize_hub_name);
            let want_from = leg.from_stop.as_deref().map(normalize_hub_name);
            let want_to = leg.to_stop.as_deref().map(normalize_hub_name);

            let mut best_score = 0_i32;
            for v in candidates {
                if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                    continue;
                }
                let matches_line = v.line.to_ascii_uppercase() == *want_line
                    || (leg.mode == "train"
                        && train_number
                            .map(|n| {
                                n.eq_ignore_ascii_case(
                                    v.brigade.as_deref().map(str::trim).unwrap_or(""),
                                )
                            })
                            .unwrap_or(false));
                if !matches_line {
                    continue;
                }

                // Zbieranie peerow z tej samej linii na potrzeby estymacji bez GPS.
                if let Some(d) = v.delay_sec {
                    let dir_boost = match (&want_dir, v.headsign.as_deref()) {
                        (Some(wd), Some(hs))
                            if !wd.is_empty() && normalize_hub_name(hs) == *wd =>
                        {
                            1.6
                        }
                        _ => 1.0,
                    };
                    let age_sec = ((now_ms - v.timestamp_ms).max(0) as f64) / 1000.0;
                    let freshness = (1.0 - age_sec / 240.0).clamp(0.3, 1.0);
                    peer_delays.push((d.max(0), dir_boost * freshness));
                }

                // Dopasowanie konkretnego kursu po przystankach i czasie rozkladowym.
                let mut score = 0;
                if let (Some(ref wf), Some(sched_dep)) = (&want_from, leg.scheduled_departure_sec) {
                    for s in &v.upcoming_stops {
                        let sn = normalize_hub_name(&s.name);
                        if !sn.is_empty() && (sn == *wf || sn.contains(wf) || wf.contains(&sn)) {
                            let diff = wrapped_time_diff(s.sched_sec, sched_dep);
                            if diff <= 300 {
                                score += 600 - diff;
                            }
                        }
                    }
                }
                if let (Some(ref wt), Some(sched_arr)) = (&want_to, leg.scheduled_arrival_sec) {
                    for s in &v.upcoming_stops {
                        let sn = normalize_hub_name(&s.name);
                        if !sn.is_empty() && (sn == *wt || sn.contains(wt) || wt.contains(&sn)) {
                            let diff = wrapped_time_diff(s.sched_sec, sched_arr);
                            if diff <= 360 {
                                score += 400 - diff;
                            }
                        }
                    }
                }
                // Dodatkowe dopasowanie po numerze pociagu dla kolei regionalnej.
                if leg.mode == "train" {
                    if let (Some(tn), Some(br)) = (train_number, v.brigade.as_deref()) {
                        let br = br.trim();
                        if !br.is_empty() && tn.eq_ignore_ascii_case(br) {
                            score += 500;
                        }
                    }
                }

                if score > best_score {
                    best_score = score;
                    exact_vehicle = Some(v);
                }
            }

            if let Some(v) = exact_vehicle {
                if let Some(delay) = v.delay_sec {
                    return DelayEstimateLegOutput {
                        id: leg.id.clone(),
                        status: "live".to_string(),
                        delay_sec: delay,
                        arrival_delay_sec: Some(delay),
                        confidence: 1.0,
                        source: "live_gps".to_string(),
                        line_avg_delay_sec: weighted_mean(&peer_delays),
                        hub_avg_delay_sec: lookup_hub_delay(leg, hubs_by_key, zones),
                        typical_delay_sec: self.lookup_typical_line_delay(
                            city,
                            want_line,
                            day_type,
                            hour_bucket,
                        ),
                        recommended_transfer_buffer_sec: compute_transfer_buffer_with_weather(
                            delay.max(0),
                            delay.max(0),
                            self.weather_buffer_multiplier(city, now_ms),
                        ),
                        cancelled: false,
                        detour: false,
                        platform: None,
                        track: None,
                        vehicle: Some(MatchedVehicleInfo {
                            vehicle_id: v.vehicle_id.clone(),
                            lat: v.lat,
                            lon: v.lon,
                            bearing: v.bearing,
                            current_stop: v.current_stop.clone(),
                            next_stop: v.next_stop.clone(),
                            model: v.model.clone(),
                            updated_at: v.timestamp_ms,
                        }),
                    };
                }
            }
        }

        // 3. Brak bezposredniego GPS: fuzja Data Science (peers + korek w wezle/korytarzu + historia).
        let line_avg = weighted_mean(&peer_delays);
        let hub_delay = lookup_hub_delay(leg, hubs_by_key, zones);
        let hist_profile = line_upper.as_ref().and_then(|l| {
            self.line_profiles
                .get(&(city.to_string(), l.clone(), day_type.to_string(), hour_bucket))
                .map(|r| r.clone())
        });
        let typical = hist_profile
            .as_ref()
            .filter(|p| p.sample_count >= 10)
            .map(|p| p.shrunk_delay_sec().round() as i32);

        let mut weighted_sum = 0.0_f64;
        let mut total_weight = 0.0_f64;
        let mut signals = Vec::new();

        // Sygnal A: inne pojazdy tej samej linii teraz w ruchu.
        if !peer_delays.is_empty() {
            let mut vals: Vec<i32> = peer_delays.iter().map(|(d, _)| *d).collect();
            vals.sort_unstable();
            let med = percentile_sorted(&vals, 0.50) as f64;
            let w = if peer_delays.len() >= 2 { 0.60 } else { 0.35 };
            // Tlumienie 0.85 przy przenoszeniu opoznienia miedzy brygadami.
            weighted_sum += (med * 0.85) * w;
            total_weight += w;
            signals.push("live_line_peers");
        }

        // Sygnal B: zator na wezle startowym/koncowym lub w komorce siatki.
        if let Some(hd) = hub_delay {
            if hd >= 150 {
                let w = 0.30;
                weighted_sum += (hd as f64 * 0.75) * w;
                total_weight += w;
                signals.push("live_corridor");
            }
        }

        // Sygnal C: profil historyczny dla bieżacej godziny i typu dnia (shrinkage).
        if let Some(ref prof) = hist_profile {
            if prof.sample_count >= 12 {
                let shrunk = prof.shrunk_delay_sec();
                let w = if peer_delays.is_empty() { 0.45 } else { 0.18 };
                weighted_sum += shrunk * w;
                total_weight += w;
                signals.push("historical_profile");
            }
        }

        let (estimated_delay, confidence, source) = if total_weight > 0.0 {
            let est = (weighted_sum / total_weight).round() as i32;
            let conf = (total_weight.min(0.92)) as f32;
            let src = if signals.len() > 1 {
                "blended"
            } else {
                signals[0]
            };
            (est, conf, src)
        } else {
            (0, 0.0, "none")
        };

        let p90_ref = hist_profile
            .as_ref()
            .map(|p| p.p90_delay_sec.round() as i32)
            .unwrap_or(estimated_delay);

        // Nie pokazujemy fałszywych alarmow dla minimalnych lub niepewnych estymacji.
        let actionable = estimated_delay >= 90 && confidence >= 0.40;
        DelayEstimateLegOutput {
            id: leg.id.clone(),
            status: if actionable { "estimated" } else { "scheduled" }.to_string(),
            delay_sec: if actionable { estimated_delay } else { 0 },
            arrival_delay_sec: if actionable {
                Some(estimated_delay)
            } else {
                None
            },
            confidence: if actionable {
                (confidence * 100.0).round() / 100.0
            } else {
                0.0
            },
            source: if actionable {
                source.to_string()
            } else {
                "none".to_string()
            },
            line_avg_delay_sec: line_avg,
            hub_avg_delay_sec: hub_delay,
            typical_delay_sec: typical,
            recommended_transfer_buffer_sec: compute_transfer_buffer_with_weather(
                p90_ref,
                estimated_delay,
                self.weather_buffer_multiplier(city, now_ms),
            ),
            cancelled: false,
            detour: false,
            platform: None,
            track: None,
            vehicle: None,
        }
    }

    fn match_plk_leg(&self, leg: &DelayEstimateLegInput) -> Option<DelayEstimateLegOutput> {
        let guard = self.rail_feed.read().ok()?;
        let mut matched: Option<&RailTripLive> = None;

        if let Some(ref tid) = leg.trip_id {
            let canon = canonical_plk_trip_id(tid);
            matched = guard
                .by_trip_id
                .get(&canon)
                .or_else(|| guard.by_trip_id.get(tid.trim()));
        }

        if matched.is_none() {
            let mut nums = Vec::new();
            if let Some(ref tn) = leg.train_number {
                nums.extend(extract_train_numbers(tn));
            }
            if let Some(ref l) = leg.line {
                nums.extend(extract_train_numbers(l));
            }
            for n in nums {
                if let Some(list) = guard.by_number.get(&n) {
                    if let Some(first) = list.first() {
                        matched = Some(first);
                        break;
                    }
                }
            }
        }

        let trip = matched?;
        let mut platform: Option<String> = None;
        let mut track: Option<String> = None;
        let mut dep_delay = trip.delay_sec;
        let mut arr_delay = trip.delay_sec;

        if let Some(sched_dep) = leg.scheduled_departure_sec {
            if let Some((best_stop, best_delta)) = best_rail_stop_match(&trip.stops, sched_dep, true) {
                dep_delay = best_delta;
                platform = best_stop.platform.clone();
                track = best_stop.track.clone();
            }
        }
        if let Some(sched_arr) = leg.scheduled_arrival_sec {
            if let Some((_, best_delta)) = best_rail_stop_match(&trip.stops, sched_arr, false) {
                arr_delay = best_delta;
            }
        }
        if platform.is_none() {
            if let Some(first_with_p) = trip.stops.iter().find(|s| s.platform.is_some()) {
                platform = first_with_p.platform.clone();
                track = first_with_p.track.clone();
            }
        }

        Some(DelayEstimateLegOutput {
            id: leg.id.clone(),
            status: "live".to_string(),
            delay_sec: dep_delay,
            arrival_delay_sec: Some(arr_delay),
            confidence: 1.0,
            source: "live_plk".to_string(),
            line_avg_delay_sec: None,
            hub_avg_delay_sec: None,
            typical_delay_sec: None,
            recommended_transfer_buffer_sec: compute_transfer_buffer(arr_delay.max(0), arr_delay.max(0)),
            cancelled: trip.cancelled,
            detour: trip.detour,
            platform,
            track,
            vehicle: None,
        })
    }

    /// Kompatybilny endpoint `/v1/rail/delays` (taki sam format jak Cloudflare Worker).
    pub fn query_rail_delays(
        &self,
        trips_param: Option<&str>,
        numbers_param: Option<&str>,
    ) -> serde_json::Value {
        let guard = match self.rail_feed.read() {
            Ok(g) => g,
            Err(_) => {
                return serde_json::json!({
                    "updatedAt": "",
                    "fetchedAt": 0,
                    "trips": {}
                })
            }
        };

        let mut out: HashMap<String, RailTripLive> = HashMap::new();
        if let Some(tp) = trips_param {
            for raw in tp.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                let canon = canonical_plk_trip_id(raw);
                if let Some(found) = guard
                    .by_trip_id
                    .get(&canon)
                    .or_else(|| guard.by_trip_id.get(raw))
                {
                    let mut cloned = found.clone();
                    cloned.trip_id = raw.to_string();
                    out.insert(raw.to_string(), cloned);
                }
            }
        }
        if let Some(np) = numbers_param {
            for num in np.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                if let Some(list) = guard.by_number.get(num) {
                    if let Some(first) = list.first() {
                        out.entry(format!("num:{num}"))
                            .or_insert_with(|| first.clone());
                    }
                }
            }
        }

        serde_json::json!({
            "updatedAt": guard.timestamp_iso,
            "fetchedAt": guard.updated_at_ms,
            "trips": out
        })
    }

    fn lookup_typical_line_delay(
        &self,
        city: &str,
        line: &str,
        day_type: &str,
        hour_bucket: u8,
    ) -> Option<i32> {
        self.line_profiles
            .get(&(
                city.to_string(),
                line.to_string(),
                day_type.to_string(),
                hour_bucket,
            ))
            .filter(|p| p.sample_count >= 10)
            .map(|p| p.shrunk_delay_sec().round() as i32)
    }

    /// Deterministyczne wykrywanie zatorow komunikacyjnych ze strumienia GPS (bez AI):
    /// 1. Zator/zatrzymanie tramwajowe: >=2 tramwaje blisko siebie stojace z opoznieniem >=3 min.
    /// 2. Zator autobusowy: >=3 autobusy z >=2 linii z wysokim opoznieniem i postojem.
    /// 3. Silny odchyl od normy na wezle: >=2 pojazdy z >=2 linii i odchyl >=+3.5 min od historii.
    fn recompute_anomalies(&self, city: &str, now_ms: i64) {
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);
        let Some(mut bucket) = self.cities.get_mut(city) else {
            return;
        };

        struct ZoneProbe {
            lat_sum: f64,
            lon_sum: f64,
            count: u32,
            tram_count: u32,
            tram_stalled: u32,
            bus_count: u32,
            bus_stalled: u32,
            delays: Vec<i32>,
            lines: HashMap<String, u32>,
            hub_votes: HashMap<String, (String, u32)>,
        }

        let mut zones: HashMap<(i32, i32), ZoneProbe> = HashMap::new();
        for v in &bucket.urban {
            if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                continue;
            }
            let Some(delay) = v.delay_sec else {
                continue;
            };
            // Pomijamy zjazdy do zajezdni i przejazdy techniczne.
            if is_depot_or_out_of_service(v) {
                continue;
            }
            // Na petli koncowej (wszystkie upcoming_stops zgodne z headsignem lub duplikat koncowki)
            // niezamknieta sesja po kursie nabija duze dodatnie opoznienie mimo braku realnego zatoru.
            if is_final_stop_only(v) {
                continue;
            }
            // Odrzucamy postoje na petli: pojazd na petli ma opoznienie bliskie 0 lub ujemne.
            if delay < LATE_THRESHOLD_SEC {
                continue;
            }
            let stalled = bucket
                .motion
                .get(&v.vehicle_id)
                .map(|m| now_ms - m.stationary_since_ms >= STALL_MIN_MS)
                .unwrap_or(false);
            // Martwa sesja GPS bez listy przystankow stojąca z duzym opoznieniem (typowa zajezdnia).
            if v.upcoming_stops.is_empty() && stalled && delay >= STALE_FINAL_STOP_DELAY_SEC {
                continue;
            }

            let (clat, clon) = cell_coords(v.lat, v.lon);
            let probe = zones.entry((clat, clon)).or_insert_with(|| ZoneProbe {
                lat_sum: 0.0,
                lon_sum: 0.0,
                count: 0,
                tram_count: 0,
                tram_stalled: 0,
                bus_count: 0,
                bus_stalled: 0,
                delays: Vec::new(),
                lines: HashMap::new(),
                hub_votes: HashMap::new(),
            });
            probe.lat_sum += v.lat;
            probe.lon_sum += v.lon;
            probe.count += 1;
            probe.delays.push(delay);
            *probe.lines.entry(v.line.to_ascii_uppercase()).or_insert(0) += 1;
            if v.mode == "tram" {
                probe.tram_count += 1;
                if stalled {
                    probe.tram_stalled += 1;
                }
            } else {
                probe.bus_count += 1;
                if stalled {
                    probe.bus_stalled += 1;
                }
            }
            if let (Some(hkey), Some(hname)) = hub_from_vehicle(v) {
                let e = probe.hub_votes.entry(hkey).or_insert_with(|| (hname, 0));
                e.1 += 1;
            }
        }

        let mut detected_ids: HashSet<String> = HashSet::new();
        let mut best_by_hub: HashMap<String, TrafficAnomaly> = HashMap::new();
        let mut unhubbed: Vec<TrafficAnomaly> = Vec::new();
        for ((clat, clon), mut p) in zones {
            if p.count < 2 {
                continue;
            }
            p.delays.sort_unstable();
            // Dolna mediana chroni przed pojedynczym outlierem (np. martwa sesja w zajezdni
            // obok jednego normalnie jadacego pojazdu z malym opoznieniem).
            let avg = lower_median(&p.delays);
            let max_d = *p.delays.last().unwrap_or(&0);
            let best_hub = p
                .hub_votes
                .iter()
                .max_by_key(|(_, (_, cnt))| *cnt)
                .map(|(k, (name, _))| (k.clone(), name.clone()));
            if best_hub
                .as_ref()
                .map(|(_, name)| is_depot_label(name))
                .unwrap_or(false)
            {
                continue;
            }
            let typical = best_hub
                .as_ref()
                .and_then(|(hkey, _)| {
                    self.hub_profiles
                        .get(&(city.to_string(), hkey.clone(), day_type.clone(), hour_bucket))
                        .filter(|hp| hp.sample_count >= 10)
                        .map(|hp| hp.shrunk_delay_sec().round() as i32)
                })
                .or_else(|| {
                    self.cell_profiles
                        .get(&(city.to_string(), clat, clon, day_type.clone(), hour_bucket))
                        .filter(|cp| cp.sample_count >= 10)
                        .map(|cp| cp.shrunk_delay_sec().round() as i32)
                });
            let delta = typical.map(|t| avg - t);

            let is_tram_stall = (p.tram_stalled >= 2 && avg >= 240)
                || (p.tram_count >= 2 && p.tram_stalled >= 1 && avg >= 300);
            let is_bus_jam = p.bus_count >= 3
                && p.lines.len() >= 2
                && avg >= 300
                && (p.bus_stalled >= 2 || avg >= 420);
            let is_hub_anomaly = p.count >= 2
                && p.lines.len() >= 2
                && avg >= 300
                && delta.map(|d| d >= 210).unwrap_or(false);

            if !is_tram_stall && !is_bus_jam && !is_hub_anomaly {
                continue;
            }

            let (kind, mode) = if is_tram_stall {
                ("tram_stall", "tram")
            } else if is_bus_jam {
                ("bus_congestion", "bus")
            } else {
                let m = if p.tram_count > 0 && p.bus_count > 0 {
                    "mixed"
                } else if p.tram_count > 0 {
                    "tram"
                } else {
                    "bus"
                };
                ("hub_anomaly", m)
            };

            let severity = if (is_tram_stall && (p.tram_stalled >= 3 || avg >= 480))
                || avg >= 600
                || delta.map(|d| d >= 420).unwrap_or(false)
            {
                "blocking"
            } else if avg >= 330 || p.tram_stalled >= 2 || p.bus_stalled >= 2 {
                "major"
            } else {
                "minor"
            };

            let id = format!("jam:{city}:{kind}:{clat}:{clon}");
            let line_list = top_line_names(p.lines, 8);
            let hub_key_opt = best_hub.as_ref().map(|(k, _)| k.clone());
            let location_name = best_hub
                .map(|(_, name)| name)
                .unwrap_or_else(|| format!("{:.4}, {:.4}", p.lat_sum / p.count as f64, p.lon_sum / p.count as f64));
            let stalled_total = p.tram_stalled + p.bus_stalled;

            let detected_at_ms = bucket
                .anomalies
                .get(&id)
                .map(|prev| prev.detected_at_ms)
                .unwrap_or(now_ms);
            let duration_sec = ((now_ms - detected_at_ms).max(0) / 1000) as u64;

            let anomaly = TrafficAnomaly {
                id,
                city: city.to_string(),
                kind: kind.to_string(),
                severity: severity.to_string(),
                mode: mode.to_string(),
                location_name,
                lat: p.lat_sum / p.count as f64,
                lon: p.lon_sum / p.count as f64,
                lines: line_list,
                stalled_vehicles: stalled_total,
                affected_vehicles: p.count,
                avg_delay_sec: avg,
                max_delay_sec: max_d,
                typical_delay_sec: typical,
                delta_vs_normal_sec: delta,
                detected_at_ms,
                updated_at_ms: now_ms,
                duration_sec,
            };

            // Scalamy anomalie tego samego wezla przecietego granica siatki ~350 m.
            if let Some(hkey) = hub_key_opt {
                let replace = match best_by_hub.get(&hkey) {
                    None => true,
                    Some(existing) => {
                        (
                            severity_rank(&anomaly.severity),
                            anomaly.affected_vehicles,
                            anomaly.avg_delay_sec,
                        ) > (
                            severity_rank(&existing.severity),
                            existing.affected_vehicles,
                            existing.avg_delay_sec,
                        )
                    }
                };
                if replace {
                    best_by_hub.insert(hkey, anomaly);
                }
            } else {
                unhubbed.push(anomaly);
            }
        }

        for anomaly in best_by_hub.into_values().chain(unhubbed.into_iter()) {
            detected_ids.insert(anomaly.id.clone());
            bucket.anomalies.insert(anomaly.id.clone(), anomaly);
        }

        // Histereza: utrzymujemy anomalie przez ANOMALY_HOLD_MS po ostatnim potwierdzeniu,
        // ale od razu kasujemy niepoprawne wpisy zajezdniowe.
        bucket.anomalies.retain(|id, a| {
            !is_depot_label(&a.location_name)
                && (detected_ids.contains(id) || now_ms - a.updated_at_ms <= ANOMALY_HOLD_MS)
        });
    }

    pub fn query_anomalies(&self, city: &str, now_ms: i64) -> AnomaliesResponse {
        self.mark_city_demand(city, now_ms);
        self.compute_anomalies(city, now_ms)
    }

    fn compute_anomalies(&self, city: &str, now_ms: i64) -> AnomaliesResponse {
        let mut anomalies: Vec<TrafficAnomaly> = self
            .cities
            .get(city)
            .map(|b| {
                b.anomalies
                    .values()
                    .filter(|a| now_ms - a.updated_at_ms <= ANOMALY_HOLD_MS)
                    .cloned()
                    .map(|mut a| {
                        a.duration_sec = ((now_ms - a.detected_at_ms).max(0) / 1000) as u64;
                        a
                    })
                    .collect()
            })
            .unwrap_or_default();

        anomalies.sort_by(|a, b| {
            severity_rank(&b.severity)
                .cmp(&severity_rank(&a.severity))
                .then_with(|| b.avg_delay_sec.cmp(&a.avg_delay_sec))
        });

        AnomaliesResponse {
            city: city.to_string(),
            updated_at: now_ms,
            anomalies,
        }
    }

    /// Pelna karta prognozy punktualnosci dla szczegolow polaczenia:
    /// 5-godzinny profil historyczny linii, najgoretszy wezel na trasie i ocena przesiadek.
    pub fn query_route_insights(
        &self,
        req: &RouteInsightsRequest,
        now_ms: i64,
    ) -> RouteInsightsResponse {
        self.mark_city_demand(&req.city, now_ms);
        let day_type = day_type_for_date_or_now(req.date.as_deref(), now_ms);
        let focus_hour = ((req.departure_sec.rem_euclid(86_400)) / 3600) as u8;

        let transit_legs: Vec<&DelayEstimateLegInput> = req
            .legs
            .iter()
            .filter(|l| l.mode != "walk" && l.line.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false))
            .collect();

        if transit_legs.is_empty() {
            return empty_route_insights(&req.city, now_ms, &day_type, focus_hour);
        }

        // Wybieramy glowna linie o najwiekszej liczbie danych lub najwyzszym ryzyku opoznienia.
        let mut best_line: Option<(String, String, u64, i32, i32, f32)> = None;
        for leg in &transit_legs {
            let line = leg.line.as_deref().unwrap_or("").trim().to_ascii_uppercase();
            let prof = self
                .line_profiles
                .get(&(req.city.clone(), line.clone(), day_type.clone(), focus_hour))
                .map(|r| r.clone());
            let (samples, mean_d, p90_d, late_r) = match prof {
                Some(p) => (
                    p.sample_count,
                    p.shrunk_delay_sec().round() as i32,
                    p.p90_delay_sec.round() as i32,
                    p.late_rate as f32,
                ),
                None => (0, 0, 0, 0.0),
            };
            let score = mean_d + if samples >= 15 { 1000 } else { (samples as i32) * 10 };
            let replace = match &best_line {
                None => true,
                Some((_, _, b_samples, b_mean, _, _)) => {
                    let b_score = *b_mean + if *b_samples >= 15 { 1000 } else { (*b_samples as i32) * 10 };
                    score > b_score
                }
            };
            if replace {
                best_line = Some((line, leg.mode.clone(), samples, mean_d, p90_d, late_r));
            }
        }

        let (focus_line, focus_mode, base_samples, mut expected_delay, mut p90_delay, mut late_prob) =
            match best_line {
                Some(t) => t,
                None => return empty_route_insights(&req.city, now_ms, &day_type, focus_hour),
            };

        // 5-godzinne okno wokol godziny odjazdu (-2h..+2h) z profili SQLite/RAM.
        let mut hourly_profile = Vec::with_capacity(5);
        let mut window_samples: u64 = 0;
        for offset in -2_i8..=2_i8 {
            let h = ((focus_hour as i8 + offset).rem_euclid(24)) as u8;
            let p = self
                .line_profiles
                .get(&(req.city.clone(), focus_line.clone(), day_type.clone(), h))
                .map(|r| r.clone());
            let (avg_s, p90_s, cnt) = match p {
                Some(prof) if prof.sample_count >= 5 => (
                    prof.shrunk_delay_sec().round() as i32,
                    prof.p90_delay_sec.round() as i32,
                    prof.sample_count,
                ),
                Some(prof) => (0, 0, prof.sample_count),
                None => (0, 0, 0),
            };
            window_samples += cnt;
            hourly_profile.push(HourlyDelayPoint {
                hour: h,
                avg_delay_sec: avg_s,
                p90_delay_sec: p90_s,
                sample_count: cnt,
                is_departure_hour: offset == 0,
            });
        }

        // Sprawdzamy tez biezace dane live dla linii i wezlow na trasie.
        let heatmap = self.query_heatmap(&req.city, None, now_ms);
        let hubs_by_key = index_hubs_by_key(&heatmap.hubs);

        let mut hotspot: Option<RouteHotspotInsight> = None;
        for leg in &transit_legs {
            for stop_opt in [leg.from_stop.as_deref(), leg.to_stop.as_deref()] {
                if let Some(stop_name) = stop_opt {
                    let key = normalize_hub_name(stop_name);
                    if let Some(hub) = hubs_by_key.get(&key) {
                        if hub.avg_delay_sec >= 150
                            && hotspot
                                .as_ref()
                                .map_or(true, |cur| hub.avg_delay_sec > cur.avg_delay_sec)
                        {
                            hotspot = Some(RouteHotspotInsight {
                                name: hub.name.clone(),
                                avg_delay_sec: hub.avg_delay_sec,
                                typical_delay_sec: hub.typical_delay_sec,
                                delta_vs_typical_sec: hub.delta_vs_typical_sec,
                                delayed_count: hub.delayed_count,
                            });
                        }
                    }
                }
            }
        }

        // Aktywna anomalia zatoru dotykajaca ktorejkolwiek z linii na trasie.
        let route_lines: HashSet<String> = transit_legs
            .iter()
            .filter_map(|l| l.line.as_deref().map(|s| s.trim().to_ascii_uppercase()))
            .collect();
        let active_anomaly = self
            .query_anomalies(&req.city, now_ms)
            .anomalies
            .into_iter()
            .find(|a| a.lines.iter().any(|l| route_lines.contains(l)));

        // Ocena ryzyka przesiadek miedzy kolejnymi odcinkami tranzytowymi.
        let mut transfer_risks = Vec::new();
        for pair in transit_legs.windows(2) {
            let prev = pair[0];
            let next = pair[1];
            let (Some(arr), Some(dep)) = (prev.scheduled_arrival_sec, next.scheduled_departure_sec)
            else {
                continue;
            };
            let margin = wrapped_time_delta(dep, arr);
            if margin < 0 || margin > 1800 {
                continue;
            }
            let feeder_line = prev.line.as_deref().unwrap_or("").trim().to_ascii_uppercase();
            let feeder_p90 = self
                .line_profiles
                .get(&(req.city.clone(), feeder_line.clone(), day_type.clone(), focus_hour))
                .filter(|p| p.sample_count >= 10)
                .map(|p| p.p90_delay_sec.round() as i32)
                .unwrap_or(0);
            if feeder_p90 >= 180 && feeder_p90 >= margin - 60 {
                let risk = if feeder_p90 >= margin + 60 {
                    "risky"
                } else {
                    "tight"
                };
                transfer_risks.push(TransferRiskInsight {
                    stop_name: prev
                        .to_stop
                        .clone()
                        .or_else(|| next.from_stop.clone())
                        .unwrap_or_default(),
                    from_line: feeder_line,
                    to_line: next.line.as_deref().unwrap_or("").trim().to_ascii_uppercase(),
                    margin_sec: margin,
                    feeder_p90_delay_sec: feeder_p90,
                    risk: risk.to_string(),
                });
            }
        }

        // Jesli mamy aktywna anomalie albo goracy wezel, podnosimy oczekiwane opoznienie.
        if let Some(ref a) = active_anomaly {
            expected_delay = expected_delay.max(a.avg_delay_sec);
            p90_delay = p90_delay.max(a.max_delay_sec);
            late_prob = late_prob.max(0.85);
        } else if let Some(ref hs) = hotspot {
            expected_delay = expected_delay.max(hs.avg_delay_sec);
            late_prob = late_prob.max(0.55);
        }

        // Karta pokazuje sie TYLKO gdy mamy realna, sensowna baze danych.
        let has_enough_history = base_samples >= 15 || window_samples >= 35;
        let ready = has_enough_history
            || active_anomaly.is_some()
            || hotspot.as_ref().map(|h| h.delayed_count >= 2).unwrap_or(false)
            || !transfer_risks.is_empty();

        let risk_level = if active_anomaly.is_some()
            || expected_delay >= 300
            || p90_delay >= 540
            || transfer_risks.iter().any(|t| t.risk == "risky")
        {
            "high"
        } else if expected_delay >= 150
            || p90_delay >= 300
            || late_prob >= 0.35
            || !transfer_risks.is_empty()
        {
            "moderate"
        } else {
            "low"
        };

        RouteInsightsResponse {
            city: req.city.clone(),
            updated_at: now_ms,
            ready,
            risk_level: risk_level.to_string(),
            day_type,
            focus_hour,
            focus_line: Some(focus_line),
            focus_mode: Some(focus_mode),
            expected_delay_sec: expected_delay,
            p90_delay_sec: p90_delay,
            late_probability: (late_prob.clamp(0.0, 1.0) * 100.0).round() / 100.0,
            sample_count: base_samples.max(window_samples),
            hourly_profile,
            hotspot,
            transfer_risks,
            active_anomaly,
        }
    }

    /// Zasiewa realistyczne dane testowe wylacznie w trybie lokalnego dema (KILOMETR_SEED_DEMO=true).
    pub fn seed_demo_data(&self, now_ms: i64) {
        let (day_type, cur_hour) = warsaw_time_bucket(now_ms);
        let demo_lines: &[(&str, &str)] = &[
            ("wroclaw", "4"),
            ("wroclaw", "10"),
            ("wroclaw", "D"),
            ("wroclaw", "145"),
            ("wroclaw", "K"),
            ("warszawa", "9"),
            ("warszawa", "17"),
            ("warszawa", "116"),
            ("krakow", "4"),
            ("krakow", "50"),
            ("krakow", "52"),
        ];

        for &(city, line) in demo_lines {
            let demo_mode = if line.chars().all(|c| c.is_ascii_digit()) && line.len() <= 2 {
                "tram"
            } else {
                "bus"
            };
            self.line_modes
                .insert((city.to_string(), line.to_string()), demo_mode.to_string());
            for offset in -4_i8..=4_i8 {
                let h = ((cur_hour as i8 + offset).rem_euclid(24)) as u8;
                // Typowy profil szczytu: mniejsze opoznienia poza szczytem, wyzsze o cur_hour / cur_hour+1.
                let base_delay = match offset {
                    -4 | -3 => 70.0,
                    -2 => 110.0,
                    -1 => 195.0,
                    0 => 320.0,
                    1 => 430.0,
                    2 => 260.0,
                    _ => 120.0,
                };
                self.line_profiles.insert(
                    (city.to_string(), line.to_string(), day_type.clone(), h),
                    HistoricalProfile {
                        sample_count: 68,
                        mean_delay_sec: base_delay,
                        p90_delay_sec: base_delay * 1.65,
                        late_rate: (base_delay / 550.0).clamp(0.12, 0.88),
                        ema_delay_sec: base_delay * 1.05,
                    },
                );
            }
        }

        // Historyczny profil wezla dla wyliczenia odchylu od normy.
        let demo_hubs: &[(&str, &str, &str, f64, f64, &[&str])] = &[
            (
                "wroclaw",
                "rondo reagana",
                "Rondo Reagana",
                51.1112,
                17.0615,
                &["4", "10", "33", "D", "145"],
            ),
            (
                "warszawa",
                "rondo dmowskiego",
                "Rondo Dmowskiego",
                52.2297,
                21.0122,
                &["7", "9", "24", "25"],
            ),
            (
                "krakow",
                "rondo mogilskie",
                "Rondo Mogilskie",
                50.0658,
                19.9593,
                &["4", "5", "50", "52"],
            ),
        ];

        for &(city, hkey, hname, lat, lon, lines) in demo_hubs {
            self.hub_meta
                .insert((city.to_string(), hkey.to_string()), (hname.to_string(), lat, lon));
            self.hub_profiles.insert(
                (city.to_string(), hkey.to_string(), day_type.clone(), cur_hour),
                TrackedProfile {
                    profile: HistoricalProfile {
                        sample_count: 95,
                        mean_delay_sec: 150.0,
                        p90_delay_sec: 280.0,
                        late_rate: 0.28,
                        ema_delay_sec: 155.0,
                    },
                    updated_at: now_ms / 1000,
                },
            );

            // Trzy tramwaje stojace blisko siebie od 6 min: wyzwala realny detektor `tram_stall`.
            let stalled_since = now_ms - 360_000;
            let mut vehs = Vec::new();
            for (idx, line) in lines.iter().take(3).enumerate() {
                let vid = format!("demo-tram-{city}-{idx}");
                vehs.push(VehicleSnapshot {
                    city: city.to_string(),
                    vehicle_id: vid.clone(),
                    line: (*line).to_string(),
                    mode: "tram".to_string(),
                    lat: lat + (idx as f64) * 0.00018,
                    lon: lon + (idx as f64) * 0.00022,
                    bearing: Some(90.0),
                    delay_sec: Some(460 + (idx as i32) * 75),
                    timestamp_ms: now_ms,
                    headsign: Some(hname.to_string()),
                    brigade: Some(format!("0{}", idx + 1)),
                    model: Some("Pesa Twist".to_string()),
                    agency: None,
                    current_stop: Some(hname.to_string()),
                    next_stop: Some(hname.to_string()),
                    upcoming_stops: Vec::new(),
                    source: "demo".to_string(),
                    is_rail: false,
                });
                let mut bucket = self.cities.entry(city.to_string()).or_default();
                bucket.motion.insert(
                    vid,
                    VehicleMotionState {
                        anchor_lat: lat + (idx as f64) * 0.00018,
                        anchor_lon: lon + (idx as f64) * 0.00022,
                        stationary_since_ms: stalled_since,
                        last_seen_ms: now_ms,
                    },
                );
            }
            self.ingest_city_vehicles(city, vehs, false, now_ms);
        }
    }

    /// Eksport Warstwy A dla miasta: `{city}/delay-profiles.json.gz`.
    /// Deterministyczny uklad BTreeMap ulatwia porownanie SHA-256 przed wysylka do R2.
    pub fn export_city_delay_profiles(&self, city: &str, now_ms: i64) -> CityDelayProfilesExport {
        let mut lines: BTreeMap<String, CityLineProfileExport> = BTreeMap::new();
        for entry in self.line_profiles.iter() {
            let (entry_city, line, day_type, hour_bucket) = entry.key();
            if entry_city != city {
                continue;
            }
            let p = entry.value();
            if p.sample_count < EXPORT_MIN_BUCKET_SAMPLES {
                continue;
            }
            let mode = self
                .line_modes
                .get(&(city.to_string(), line.clone()))
                .map(|m| m.clone())
                .unwrap_or_else(|| "bus".to_string());
            let line_entry = lines
                .entry(line.clone())
                .or_insert_with(|| CityLineProfileExport {
                    mode,
                    buckets: BTreeMap::new(),
                    directions: BTreeMap::new(),
                });
            let tuple = (
                p.sample_count,
                p.shrunk_delay_sec().round() as i32,
                p.p90_delay_sec.round() as i32,
                (p.late_rate * 100.0).round().clamp(0.0, 100.0) as u8,
            );
            line_entry
                .buckets
                .entry(day_type.clone())
                .or_default()
                .insert(hour_bucket.to_string(), tuple);
        }

        // Dolaczamy do 6 najczesciej obserwowanych kierunkow per linia (min 3 probki w kubelku).
        struct DirAccum {
            total_samples: u64,
            buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32, u8)>>,
        }
        let mut dir_by_line: HashMap<String, HashMap<String, DirAccum>> = HashMap::new();
        for entry in self.line_dir_profiles.iter() {
            let (entry_city, line, dkey, day_type, hour_bucket) = entry.key();
            if entry_city != city {
                continue;
            }
            let p = entry.value();
            if p.sample_count < EXPORT_MIN_BUCKET_SAMPLES {
                continue;
            }
            let tuple = (
                p.sample_count,
                p.shrunk_delay_sec().round() as i32,
                p.p90_delay_sec.round() as i32,
                (p.late_rate * 100.0).round().clamp(0.0, 100.0) as u8,
            );
            let acc = dir_by_line
                .entry(line.clone())
                .or_default()
                .entry(dkey.clone())
                .or_insert_with(|| DirAccum {
                    total_samples: 0,
                    buckets: BTreeMap::new(),
                });
            acc.total_samples = acc.total_samples.saturating_add(p.sample_count);
            acc.buckets
                .entry(day_type.clone())
                .or_default()
                .insert(hour_bucket.to_string(), tuple);
        }
        for (line, dirs_map) in dir_by_line {
            let Some(line_entry) = lines.get_mut(&line) else {
                continue;
            };
            let mut ranked: Vec<(String, DirAccum)> = dirs_map.into_iter().collect();
            ranked.sort_by(|a, b| {
                b.1.total_samples
                    .cmp(&a.1.total_samples)
                    .then_with(|| a.0.cmp(&b.0))
            });
            ranked.truncate(EXPORT_MAX_DIRECTIONS_PER_LINE);
            for (dkey, acc) in ranked {
                let name = self
                    .line_dir_meta
                    .get(&(city.to_string(), line.clone(), dkey.clone()))
                    .map(|m| m.clone())
                    .unwrap_or_else(|| dkey.clone());
                line_entry
                    .directions
                    .insert(dkey, CityLineDirectionProfileExport { name, buckets: acc.buckets });
            }
        }

        // Zbieramy wszystkie probki wezlow miasta, filtrujemy >= 10 lacznie i bierzemy top 250.
        struct HubAccum {
            total_samples: u64,
            buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32)>>,
        }
        let mut hub_acc: HashMap<String, HubAccum> = HashMap::new();
        for entry in self.hub_profiles.iter() {
            let (entry_city, hkey, day_type, hour_bucket) = entry.key();
            if entry_city != city {
                continue;
            }
            let p = entry.value();
            let acc = hub_acc.entry(hkey.clone()).or_insert_with(|| HubAccum {
                total_samples: 0,
                buckets: BTreeMap::new(),
            });
            acc.total_samples = acc.total_samples.saturating_add(p.sample_count);
            if p.sample_count >= EXPORT_MIN_BUCKET_SAMPLES {
                let tuple = (
                    p.sample_count,
                    p.shrunk_delay_sec().round() as i32,
                    p.p90_delay_sec.round() as i32,
                );
                acc.buckets
                    .entry(day_type.clone())
                    .or_default()
                    .insert(hour_bucket.to_string(), tuple);
            }
        }

        let mut ranked_hubs: Vec<(String, HubAccum)> = hub_acc
            .into_iter()
            .filter(|(_, acc)| {
                acc.total_samples >= EXPORT_MIN_HUB_TOTAL_SAMPLES && !acc.buckets.is_empty()
            })
            .collect();
        ranked_hubs.sort_by(|a, b| {
            b.1.total_samples
                .cmp(&a.1.total_samples)
                .then_with(|| a.0.cmp(&b.0))
        });
        ranked_hubs.truncate(EXPORT_MAX_HUBS);

        let mut hubs: BTreeMap<String, CityHubProfileExport> = BTreeMap::new();
        for (hkey, acc) in ranked_hubs {
            let (name, lat, lon) = self
                .hub_meta
                .get(&(city.to_string(), hkey.clone()))
                .map(|m| (clean_hub_display_name(&m.0), m.1, m.2))
                .unwrap_or_else(|| (hkey.clone(), 0.0, 0.0));
            hubs.insert(
                hkey,
                CityHubProfileExport {
                    name,
                    lat: round_coord(lat),
                    lon: round_coord(lon),
                    buckets: acc.buckets,
                },
            );
        }

        CityDelayProfilesExport {
            schema_version: 1,
            city: city.to_string(),
            generated_at: format_iso_utc(now_ms),
            generated_at_ms: now_ms,
            min_samples: EXPORT_MIN_BUCKET_SAMPLES,
            lines,
            hubs,
        }
    }

    /// Eksport Warstwy A dla kolei: `polska/rail-delay-profiles.json.gz`.
    pub fn export_rail_delay_profiles(&self, now_ms: i64) -> RailDelayProfilesExport {
        let mut carriers: BTreeMap<String, RailCarrierProfileExport> = BTreeMap::new();

        struct TrainAccum {
            agency: String,
            train_key: String,
            total_samples: u64,
            buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32, u8, u8)>>,
        }
        let mut train_acc: HashMap<(String, String), TrainAccum> = HashMap::new();

        for entry in self.rail_profiles.iter() {
            let (agency, train_key, day_type, hour_bucket) = entry.key();
            let p = entry.value();
            if p.sample_count < EXPORT_MIN_BUCKET_SAMPLES {
                continue;
            }
            let tuple = (
                p.sample_count,
                p.shrunk_delay_sec().round() as i32,
                p.p90_delay_sec.round() as i32,
                (p.late_rate * 100.0).round().clamp(0.0, 100.0) as u8,
                (p.cancel_rate * 100.0).round().clamp(0.0, 100.0) as u8,
            );

            if train_key == "*" {
                carriers
                    .entry(agency.clone())
                    .or_insert_with(|| RailCarrierProfileExport {
                        buckets: BTreeMap::new(),
                    })
                    .buckets
                    .entry(day_type.clone())
                    .or_default()
                    .insert(hour_bucket.to_string(), tuple);
            } else {
                let acc = train_acc
                    .entry((agency.clone(), train_key.clone()))
                    .or_insert_with(|| TrainAccum {
                        agency: agency.clone(),
                        train_key: train_key.clone(),
                        total_samples: 0,
                        buckets: BTreeMap::new(),
                    });
                acc.total_samples = acc.total_samples.saturating_add(p.sample_count);
                acc.buckets
                    .entry(day_type.clone())
                    .or_default()
                    .insert(hour_bucket.to_string(), tuple);
            }
        }

        let mut ranked_trains: Vec<TrainAccum> = train_acc.into_values().collect();
        ranked_trains.sort_by(|a, b| {
            b.total_samples
                .cmp(&a.total_samples)
                .then_with(|| a.agency.cmp(&b.agency))
                .then_with(|| a.train_key.cmp(&b.train_key))
        });
        ranked_trains.truncate(EXPORT_MAX_TRAINS);

        let mut trains: BTreeMap<String, RailTrainProfileExport> = BTreeMap::new();
        for t in ranked_trains {
            let map_key = format!("{}:{}", t.agency, t.train_key);
            trains.insert(
                map_key,
                RailTrainProfileExport {
                    agency: t.agency,
                    train_key: t.train_key,
                    buckets: t.buckets,
                },
            );
        }

        RailDelayProfilesExport {
            schema_version: 1,
            generated_at: format_iso_utc(now_ms),
            generated_at_ms: now_ms,
            min_samples: EXPORT_MIN_BUCKET_SAMPLES,
            carriers,
            trains,
        }
    }

    pub fn compute_bottlenecks(
        &self,
        city: &str,
        now_ms: i64,
    ) -> Vec<CityLiveBottleneckExport> {
        let now_sec = now_ms / 1000;
        let cutoff = now_sec - BOTTLENECK_WINDOW_SECS;
        let (day_type, hour_bucket) = warsaw_time_bucket(now_ms);

        struct VehicleSegAcc {
            line: String,
            mode: String,
            total_gain_sec: i32,
            last_delay_sec: i32,
            last_ts_sec: i64,
            stalled: bool,
        }

        struct SegAcc {
            label: String,
            from_stop: Option<String>,
            to_stop: Option<String>,
            lat_sum: f64,
            lon_sum: f64,
            count: usize,
            cell_lat: i32,
            cell_lon: i32,
            vehicles: HashMap<String, VehicleSegAcc>,
        }

        let Some(bucket) = self.cities.get(city) else {
            return Vec::new();
        };

        let mut segs: HashMap<String, SegAcc> = HashMap::new();
        for s in bucket
            .bottleneck_samples
            .iter()
            .filter(|s| s.ts_sec >= cutoff)
        {
            let seg = segs.entry(s.seg_key.clone()).or_insert_with(|| SegAcc {
                label: s.label.clone(),
                from_stop: s.from_stop.clone(),
                to_stop: s.to_stop.clone(),
                lat_sum: 0.0,
                lon_sum: 0.0,
                count: 0,
                cell_lat: s.cell_lat,
                cell_lon: s.cell_lon,
                vehicles: HashMap::new(),
            });
            seg.lat_sum += s.lat;
            seg.lon_sum += s.lon;
            seg.count += 1;

            let veh = seg
                .vehicles
                .entry(s.vehicle_id.clone())
                .or_insert_with(|| VehicleSegAcc {
                    line: s.line.clone(),
                    mode: s.mode.clone(),
                    total_gain_sec: 0,
                    last_delay_sec: s.delay_sec,
                    last_ts_sec: s.ts_sec,
                    stalled: false,
                });
            veh.total_gain_sec += s.gain_sec;
            if s.ts_sec >= veh.last_ts_sec {
                veh.last_ts_sec = s.ts_sec;
                veh.last_delay_sec = s.delay_sec;
            }
            if s.stalled {
                veh.stalled = true;
            }
        }
        drop(bucket);

        let mut scored: Vec<(f64, CityLiveBottleneckExport)> = Vec::new();
        for (seg_key, acc) in segs {
            if acc.vehicles.len() < BOTTLENECK_MIN_AFFECTED_VEHICLES || acc.count == 0 {
                continue;
            }

            let gains: Vec<i32> = acc.vehicles.values().map(|v| v.total_gain_sec).collect();
            let avg_gain_sec = rounded_mean(&gains);
            if avg_gain_sec < BOTTLENECK_MIN_AVG_GAIN_SEC {
                continue;
            }

            let delays: Vec<i32> = acc
                .vehicles
                .values()
                .map(|v| v.last_delay_sec.max(0))
                .collect();
            let avg_delay_sec = rounded_mean(&delays);

            let mut tram_vehicles: u32 = 0;
            let mut tram_stalled: u32 = 0;
            let mut bus_vehicles: u32 = 0;
            let mut bus_stalled: u32 = 0;
            let mut line_acc: HashMap<String, (String, Vec<i32>)> = HashMap::new();

            for v in acc.vehicles.values() {
                if v.mode == "tram" {
                    tram_vehicles += 1;
                    if v.stalled {
                        tram_stalled += 1;
                    }
                } else {
                    bus_vehicles += 1;
                    if v.stalled {
                        bus_stalled += 1;
                    }
                }
                let entry = line_acc
                    .entry(v.line.clone())
                    .or_insert_with(|| (v.mode.clone(), Vec::new()));
                entry.1.push(v.total_gain_sec);
            }

            let affected_vehicles = acc.vehicles.len() as u32;
            let stalled_vehicles = tram_stalled + bus_stalled;
            let distinct_lines = line_acc.len();
            let mode = if tram_vehicles > 0 && bus_vehicles > 0 {
                "mixed"
            } else if tram_vehicles > 0 {
                "tram"
            } else {
                "bus"
            };

            let cause = if tram_stalled >= 1 && (tram_vehicles >= bus_vehicles || tram_stalled >= 2)
            {
                "tram_stall"
            } else if bus_stalled >= 1 && bus_vehicles >= tram_vehicles {
                "bus_congestion"
            } else if tram_vehicles > 0 && bus_vehicles > 0 {
                "mixed_congestion"
            } else if bus_vehicles >= 2 && distinct_lines >= 2 && avg_gain_sec >= 60 {
                "bus_congestion"
            } else {
                "slow_segment"
            };

            let mut top_lines: Vec<(CityLiveBottleneckLineExport, usize)> = line_acc
                .into_iter()
                .map(|(line, (lmode, lgains))| {
                    let cnt = lgains.len();
                    (
                        CityLiveBottleneckLineExport {
                            line,
                            mode: lmode,
                            avg_gain_sec: rounded_mean(&lgains),
                        },
                        cnt,
                    )
                })
                .collect();
            top_lines.sort_by(|a, b| {
                b.0.avg_gain_sec
                    .cmp(&a.0.avg_gain_sec)
                    .then_with(|| b.1.cmp(&a.1))
                    .then_with(|| a.0.line.cmp(&b.0.line))
            });
            let positive_lines: Vec<CityLiveBottleneckLineExport> = top_lines
                .iter()
                .filter(|(l, _)| l.avg_gain_sec > 0)
                .take(4)
                .map(|(l, _)| l.clone())
                .collect();
            let final_lines = if !positive_lines.is_empty() {
                positive_lines
            } else {
                top_lines.into_iter().take(4).map(|(l, _)| l).collect()
            };

            let typical = acc
                .from_stop
                .as_deref()
                .or(acc.to_stop.as_deref())
                .map(normalize_hub_name)
                .filter(|k| !k.is_empty())
                .and_then(|hkey| {
                    self.hub_profiles
                        .get(&(city.to_string(), hkey, day_type.clone(), hour_bucket))
                        .filter(|p| p.sample_count >= 10)
                        .map(|p| p.shrunk_delay_sec().round() as i32)
                })
                .or_else(|| {
                    self.cell_profiles
                        .get(&(
                            city.to_string(),
                            acc.cell_lat,
                            acc.cell_lon,
                            day_type.clone(),
                            hour_bucket,
                        ))
                        .filter(|p| p.sample_count >= 10)
                        .map(|p| p.shrunk_delay_sec().round() as i32)
                });
            let delta = typical.map(|t| avg_delay_sec - t);

            let line_bonus = if distinct_lines >= 2 { 1.15 } else { 1.0 };
            let score = (avg_gain_sec as f64)
                * (affected_vehicles as f64).sqrt()
                * (1.0 + 0.35 * (stalled_vehicles.min(4) as f64))
                * line_bonus;

            scored.push((
                score,
                CityLiveBottleneckExport {
                    id: seg_key,
                    label: acc.label,
                    from_stop: acc.from_stop,
                    to_stop: acc.to_stop,
                    lat: round_coord(acc.lat_sum / acc.count as f64),
                    lon: round_coord(acc.lon_sum / acc.count as f64),
                    avg_gain_sec,
                    avg_delay_sec,
                    affected_vehicles,
                    stalled_vehicles,
                    mode: mode.to_string(),
                    cause: cause.to_string(),
                    top_lines: final_lines,
                    typical_delay_sec: typical,
                    delta_vs_typical_sec: delta,
                },
            ));
        }

        scored.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| b.1.avg_gain_sec.cmp(&a.1.avg_gain_sec))
                .then_with(|| b.1.affected_vehicles.cmp(&a.1.affected_vehicles))
        });
        scored
            .into_iter()
            .take(BOTTLENECK_MAX_EXPORT)
            .map(|(_, item)| item)
            .collect()
    }

    /// Eksport Warstwy B dla miasta: `{city}/live-delays.json` (camelCase, bez wyzwalania boostu).
    pub fn export_city_live_delays(
        &self,
        city: &str,
        now_ms: i64,
        ttl_sec: u64,
    ) -> CityLiveDelaysExport {
        let (day_type, hour) = warsaw_time_bucket(now_ms);
        let hm = self.compute_heatmap(city, None, now_ms);
        let lines_resp = self.compute_lines(city, None, now_ms);
        let anomalies_resp = self.compute_anomalies(city, now_ms);
        let bottlenecks = self.compute_bottlenecks(city, now_ms);

        let lines = lines_resp
            .lines
            .into_iter()
            .map(|l| CityLiveLineExport {
                line: l.line,
                mode: l.mode,
                active_vehicles: l.active_vehicles,
                avg_delay_sec: l.avg_delay_sec,
                median_delay_sec: l.median_delay_sec,
                p90_delay_sec: l.p90_delay_sec,
                delayed_ratio: l.delayed_ratio,
                trend: l.trend,
                typical_delay_sec: l.typical_delay_sec,
                estimated_untracked_delay_sec: l.estimated_untracked_delay_sec,
                estimate_confidence: l.estimate_confidence,
                recommended_transfer_buffer_sec: l.recommended_transfer_buffer_sec,
            })
            .collect();

        let hubs = hm
            .hubs
            .into_iter()
            .map(|h| CityLiveHubExport {
                id: h.id.strip_prefix("hub:").unwrap_or(&h.id).to_string(),
                name: h.name,
                lat: round_coord(h.lat),
                lon: round_coord(h.lon),
                avg_delay_sec: h.avg_delay_sec,
                p90_delay_sec: h.p90_delay_sec,
                max_delay_sec: h.max_delay_sec,
                vehicle_count: h.vehicle_count,
                delayed_count: h.delayed_count,
                severity: h.severity,
                top_lines: h.top_lines,
                typical_delay_sec: h.typical_delay_sec,
                delta_vs_typical_sec: h.delta_vs_typical_sec,
            })
            .collect();

        let anomalies = anomalies_resp
            .anomalies
            .into_iter()
            .map(|a| CityLiveAnomalyExport {
                id: a.id,
                city: a.city,
                kind: a.kind,
                severity: a.severity,
                mode: a.mode,
                location_name: a.location_name,
                lat: round_coord(a.lat),
                lon: round_coord(a.lon),
                lines: a.lines,
                stalled_vehicles: a.stalled_vehicles,
                affected_vehicles: a.affected_vehicles,
                avg_delay_sec: a.avg_delay_sec,
                max_delay_sec: a.max_delay_sec,
                typical_delay_sec: a.typical_delay_sec,
                delta_vs_normal_sec: a.delta_vs_normal_sec,
                detected_at_ms: a.detected_at_ms,
                updated_at_ms: a.updated_at_ms,
                duration_sec: a.duration_sec,
            })
            .collect();

        CityLiveDelaysExport {
            schema_version: 1,
            city: city.to_string(),
            updated_at_ms: now_ms,
            ttl_sec,
            day_type,
            hour,
            active_vehicles: hm.summary.active_vehicles,
            weather: self.city_weather(city, now_ms),
            lines,
            hubs,
            anomalies,
            bottlenecks,
            verified_detours: Vec::new(),
            verified_temporary_lines: Vec::new(),
            corridor_forecasts: Vec::new(),
        }
    }

    /// Eksport Warstwy B dla kolei: `polska/rail-live-delays.json` (camelCase).
    pub fn export_rail_live_delays(&self, now_ms: i64, ttl_sec: u64) -> RailLiveDelaysExport {
        let (day_type, hour) = warsaw_time_bucket(now_ms);
        let (source, unique_trips): (String, Vec<RailTripLive>) = match self.rail_feed.read() {
            Ok(guard) => {
                let mut seen = HashSet::new();
                let mut list = Vec::new();
                for trip in guard.by_trip_id.values() {
                    if seen.insert(trip.trip_id.clone()) {
                        list.push(trip.clone());
                    }
                }
                let src = if guard.source.is_empty() {
                    "none".to_string()
                } else {
                    guard.source.clone()
                };
                (src, list)
            }
            Err(_) => ("none".to_string(), Vec::new()),
        };

        struct CarrierAcc {
            delays: Vec<i32>,
            delayed_count: u32,
            cancelled_count: u32,
        }
        let mut carrier_map: HashMap<String, CarrierAcc> = HashMap::new();
        let mut trains: BTreeMap<String, RailLiveTrainEntry> = BTreeMap::new();

        for trip in &unique_trips {
            let agency = {
                let a = trip.agency.trim().to_ascii_uppercase();
                if a.is_empty() {
                    "PLK".to_string()
                } else {
                    a
                }
            };
            let pos_delay = trip.delay_sec.clamp(0, MAX_RAIL_DELAY_SEC);
            let acc = carrier_map.entry(agency.clone()).or_insert_with(|| CarrierAcc {
                delays: Vec::new(),
                delayed_count: 0,
                cancelled_count: 0,
            });
            acc.delays.push(pos_delay);
            if pos_delay >= 300 {
                acc.delayed_count += 1;
            }
            if trip.cancelled {
                acc.cancelled_count += 1;
            }

            // W mapie trains wysylamy tylko pociagi opoznione >= 2 min, odwolane lub na objezdzie.
            if pos_delay >= 120 || trip.cancelled || trip.detour {
                let number = trip
                    .numbers
                    .first()
                    .cloned()
                    .unwrap_or_else(|| trip.trip_id.clone());
                let (last_station, platform, track) = extract_rail_live_location(trip);
                let typical = self
                    .rail_profiles
                    .get(&(agency.clone(), number.clone(), day_type.clone(), hour))
                    .filter(|p| p.sample_count >= EXPORT_MIN_BUCKET_SAMPLES)
                    .or_else(|| {
                        self.rail_profiles
                            .get(&(agency.clone(), "*".to_string(), day_type.clone(), hour))
                            .filter(|p| p.sample_count >= EXPORT_MIN_BUCKET_SAMPLES)
                    })
                    .map(|p| p.shrunk_delay_sec().round() as i32);

                let map_key = format!("{agency}:{number}");
                let entry = RailLiveTrainEntry {
                    agency,
                    number,
                    delay_sec: pos_delay,
                    cancelled: trip.cancelled,
                    detour: trip.detour,
                    last_station,
                    platform,
                    track,
                    typical_delay_sec: typical,
                };
                // Przy kolizji numeru zachowujemy wpis z wiekszym opoznieniem lub odwolaniem.
                trains
                    .entry(map_key)
                    .and_modify(|prev| {
                        if entry.delay_sec > prev.delay_sec || (entry.cancelled && !prev.cancelled)
                        {
                            *prev = entry.clone();
                        }
                    })
                    .or_insert(entry);
            }
        }

        let mut carriers: Vec<RailLiveCarrierSummary> = carrier_map
            .into_iter()
            .map(|(agency, mut acc)| {
                let active_trains = acc.delays.len() as u32;
                let avg_delay_sec = rounded_mean(&acc.delays);
                acc.delays.sort_unstable();
                let p90_delay_sec = percentile_sorted(&acc.delays, 0.90);
                let delayed_ratio = if active_trains > 0 {
                    ((acc.delayed_count as f32 / active_trains as f32) * 100.0).round() / 100.0
                } else {
                    0.0
                };
                let typical_delay_sec = self
                    .rail_profiles
                    .get(&(agency.clone(), "*".to_string(), day_type.clone(), hour))
                    .filter(|p| p.sample_count >= EXPORT_MIN_BUCKET_SAMPLES)
                    .map(|p| p.shrunk_delay_sec().round() as i32);
                RailLiveCarrierSummary {
                    agency,
                    active_trains,
                    avg_delay_sec,
                    p90_delay_sec,
                    delayed_ratio,
                    cancelled_count: acc.cancelled_count,
                    typical_delay_sec,
                }
            })
            .collect();
        carriers.sort_by(|a, b| {
            b.active_trains
                .cmp(&a.active_trains)
                .then_with(|| a.agency.cmp(&b.agency))
        });

        let disruptions = self
            .rail_disruptions
            .read()
            .map(|guard| {
                if guard.0 > 0 && now_ms - guard.0 <= MAX_DISRUPTION_AGE_MS {
                    guard.1.clone()
                } else {
                    Vec::new()
                }
            })
            .unwrap_or_default();

        RailLiveDelaysExport {
            schema_version: 1,
            updated_at_ms: now_ms,
            ttl_sec,
            day_type,
            hour,
            source,
            active_trains: unique_trips.len() as u32,
            carriers,
            trains,
            disruptions,
        }
    }

    fn record_calibration_sample(
        &self,
        city: &str,
        vehicle_id: &str,
        mode: &str,
        lat: f64,
        lon: f64,
        delay_sec: i32,
        now_ms: i64,
    ) {
        if !matches!(mode, "bus" | "tram" | "trolleybus" | "train") {
            return;
        }
        if self.prev_moving_delay.len() > 6000 {
            self.prev_moving_delay
                .retain(|_, st| now_ms - st.ts_ms <= CALIB_MAX_DT_MS * 2);
        }
        let key = (city.to_string(), vehicle_id.to_string());
        let prev = self.prev_moving_delay.get(&key).map(|r| r.clone());
        match prev {
            Some(st) => {
                let dt_ms = now_ms - st.ts_ms;
                if (CALIB_MIN_DT_MS..=CALIB_MAX_DT_MS).contains(&dt_ms) {
                    let moved_m = distance_meters_approx(st.lat, st.lon, lat, lon);
                    if moved_m >= CALIB_MIN_DISTANCE_M
                        && st.delay_sec >= CALIB_MIN_PREV_DELAY_SEC
                        && delay_sec >= 0
                    {
                        let raw_ratio = (delay_sec as f64) / (st.delay_sec as f64);
                        if raw_ratio <= CALIB_MAX_RATIO {
                            let dt_min = (dt_ms as f64) / 60_000.0;
                            let ratio_10 = raw_ratio.powf(10.0 / dt_min);
                            if ratio_10.is_finite() && ratio_10 <= CALIB_MAX_RATIO {
                                self.calibration
                                    .entry(mode.to_string())
                                    .and_modify(|acc| {
                                        acc.sample_count += 1;
                                        acc.ratio_sum += ratio_10;
                                    })
                                    .or_insert(CalibrationAccum {
                                        sample_count: 1,
                                        ratio_sum: ratio_10,
                                    });
                            }
                        }
                    }
                    self.prev_moving_delay.insert(
                        key,
                        PrevMovingDelay {
                            lat,
                            lon,
                            delay_sec,
                            ts_ms: now_ms,
                        },
                    );
                } else if dt_ms > CALIB_MAX_DT_MS {
                    self.prev_moving_delay.insert(
                        key,
                        PrevMovingDelay {
                            lat,
                            lon,
                            delay_sec,
                            ts_ms: now_ms,
                        },
                    );
                }
            }
            None if delay_sec >= CALIB_MIN_PREV_DELAY_SEC => {
                self.prev_moving_delay.insert(
                    key,
                    PrevMovingDelay {
                        lat,
                        lon,
                        delay_sec,
                        ts_ms: now_ms,
                    },
                );
            }
            None => {}
        }
    }

    /// Pokrycie pola delay_sec w aktywnych pojazdach per miasto.
    pub fn city_delay_coverage(&self, now_ms: i64) -> Vec<CityDelayCoverage> {
        let mut out = Vec::new();
        for entry in self.cities.iter() {
            let bucket = entry.value();
            let mut total = 0u32;
            let mut with_delay = 0u32;
            for v in bucket.urban.iter().chain(bucket.rail.iter()) {
                if now_ms - v.timestamp_ms > MAX_VEHICLE_AGE_MS {
                    continue;
                }
                if !v.is_rail && is_depot_or_out_of_service(v) {
                    continue;
                }
                total += 1;
                if v.delay_sec.is_some() {
                    with_delay += 1;
                }
            }
            if total == 0 {
                continue;
            }
            let ratio = ((with_delay as f32 / total as f32) * 100.0).round() / 100.0;
            out.push(CityDelayCoverage {
                city: entry.key().clone(),
                total_vehicles: total,
                with_delay_count: with_delay,
                with_delay_ratio: ratio,
            });
        }
        out.sort_by(|a, b| a.city.cmp(&b.city));
        out
    }

    /// Eksport pokrycia GPS i kalibracji wygasania opoznien: `telemetry/coverage.json`.
    pub fn export_coverage(&self, now_ms: i64) -> CoverageExport {
        let cities = self.city_delay_coverage(now_ms);
        let mut calibration: BTreeMap<String, ModeCalibrationExport> = BTreeMap::new();
        for entry in self.calibration.iter() {
            let acc = entry.value();
            if acc.sample_count == 0 {
                continue;
            }
            let avg_ratio = acc.ratio_sum / acc.sample_count as f64;
            let half_life = if avg_ratio > 0.01 && avg_ratio < 0.99 {
                let raw = -10.0 * std::f64::consts::LN_2 / avg_ratio.ln();
                if raw.is_finite() && raw > 0.0 {
                    Some((raw * 10.0).round() / 10.0)
                } else {
                    None
                }
            } else {
                None
            };
            calibration.insert(
                entry.key().clone(),
                ModeCalibrationExport {
                    sample_count: acc.sample_count,
                    avg_ratio_per_10_min: (avg_ratio * 1000.0).round() / 1000.0,
                    estimated_half_life_min: half_life,
                },
            );
        }
        CoverageExport {
            schema_version: 1,
            updated_at_ms: now_ms,
            cities,
            calibration,
        }
    }

    /// Publiczne zbiorcze podsumowanie calej sieci: `telemetry/network-summary.json`.
    pub fn export_network_summary(&self, now_ms: i64, uptime_secs: u64) -> NetworkSummaryExport {
        let rail = self.export_rail_live_delays(now_ms, 180);
        let rail_carriers: Vec<NetworkSummaryCarrier> = rail
            .carriers
            .into_iter()
            .map(|c| NetworkSummaryCarrier {
                agency: c.agency,
                active_trains: c.active_trains,
                avg_delay_sec: c.avg_delay_sec,
                p90_delay_sec: c.p90_delay_sec,
                delayed_ratio: c.delayed_ratio,
            })
            .collect();

        let cov_by_city: HashMap<String, f32> = self
            .city_delay_coverage(now_ms)
            .into_iter()
            .map(|c| (c.city, c.with_delay_ratio))
            .collect();

        let city_ids: Vec<String> = self.cities.iter().map(|e| e.key().clone()).collect();
        let mut cities = Vec::new();
        let mut total_vehicles = 0u32;
        let mut total_anomalies = 0u32;

        for city_id in city_ids {
            let hm = self.compute_heatmap(&city_id, None, now_ms);
            let active = hm.summary.active_vehicles;
            if active == 0 {
                continue;
            }
            let anomalies = self.compute_anomalies(&city_id, now_ms);
            let anomalies_count = anomalies.anomalies.len() as u32;
            total_vehicles = total_vehicles.saturating_add(active);
            total_anomalies = total_anomalies.saturating_add(anomalies_count);

            let delayed_ratio = ((hm.summary.delayed_vehicles as f32 / active as f32) * 100.0)
                .round()
                / 100.0;
            let with_delay_ratio = cov_by_city.get(&city_id).copied().unwrap_or(0.0);
            let weather = self.city_weather(&city_id, now_ms).map(|w| NetworkSummaryWeather {
                temp_c: w.temp_c,
                condition: w.condition,
                buffer_multiplier: w.buffer_multiplier,
            });
            let mut top_hubs: Vec<NetworkSummaryHub> = hm
                .hubs
                .into_iter()
                .map(|h| NetworkSummaryHub {
                    name: h.name,
                    avg_delay_sec: h.avg_delay_sec,
                    severity: h.severity,
                })
                .collect();
            top_hubs.sort_by(|a, b| b.avg_delay_sec.cmp(&a.avg_delay_sec));
            top_hubs.truncate(3);

            cities.push(NetworkSummaryCity {
                city: city_id,
                active_vehicles: active,
                with_delay_ratio,
                avg_delay_sec: hm.summary.avg_delay_sec,
                p90_delay_sec: hm.summary.p90_delay_sec,
                delayed_ratio,
                anomalies_count,
                weather,
                top_hubs,
            });
        }

        cities.sort_by(|a, b| {
            b.active_vehicles
                .cmp(&a.active_vehicles)
                .then_with(|| a.city.cmp(&b.city))
        });

        NetworkSummaryExport {
            schema_version: 1,
            updated_at_ms: now_ms,
            uptime_secs,
            total_vehicles,
            total_trains: rail.active_trains,
            active_cities: cities.len() as u32,
            total_anomalies,
            rail_source: rail.source,
            rail_carriers,
            cities,
        }
    }
}

fn empty_route_insights(
    city: &str,
    now_ms: i64,
    day_type: &str,
    focus_hour: u8,
) -> RouteInsightsResponse {
    RouteInsightsResponse {
        city: city.to_string(),
        updated_at: now_ms,
        ready: false,
        risk_level: "low".to_string(),
        day_type: day_type.to_string(),
        focus_hour,
        focus_line: None,
        focus_mode: None,
        expected_delay_sec: 0,
        p90_delay_sec: 0,
        late_probability: 0.0,
        sample_count: 0,
        hourly_profile: Vec::new(),
        hotspot: None,
        transfer_risks: Vec::new(),
        active_anomaly: None,
    }
}

/// Algorytm Meeusa/Jonesa/Butchera dla daty Niedzieli Wielkanocnej (kalendarz gregorianski).
fn easter_sunday(year: i16) -> Option<Date> {
    let y = year as i32;
    let a = y % 19;
    let b = y / 100;
    let c = y % 100;
    let d = b / 4;
    let e = b % 4;
    let f = (b + 8) / 25;
    let g = (b - f + 1) / 3;
    let h = (19 * a + b - d - g + 15) % 30;
    let i = c / 4;
    let k = c % 4;
    let l = (32 + 2 * e + 2 * i - h - k) % 7;
    let m = (a + 11 * h + 22 * l) / 451;
    let month = ((h + l - 7 * m + 114) / 31) as i8;
    let day = (((h + l - 7 * m + 114) % 31) + 1) as i8;
    Date::new(year, month, day).ok()
}

/// Sprawdza, czy data jest polskim swietem ustawowo wolnym od pracy (rozklad swiateczny).
pub fn is_polish_public_holiday(date: Date) -> bool {
    let fixed = matches!(
        (date.month(), date.day()),
        (1, 1)
            | (1, 6)
            | (5, 1)
            | (5, 3)
            | (8, 15)
            | (11, 1)
            | (11, 11)
            | (12, 25)
            | (12, 26)
    ) || (date.year() >= 2025 && date.month() == 12 && date.day() == 24);
    if fixed {
        return true;
    }
    if let Some(easter) = easter_sunday(date.year()) {
        if let Ok(span) = easter.until(date) {
            return matches!(span.get_days(), 0 | 1 | 49 | 60);
        }
    }
    false
}

fn day_type_from_weekday(weekday: Weekday) -> &'static str {
    match weekday {
        Weekday::Saturday => "saturday",
        Weekday::Sunday => "sunday",
        _ => "weekday",
    }
}

fn day_type_for_date(date: Date) -> &'static str {
    if is_polish_public_holiday(date) {
        return "sunday";
    }
    day_type_from_weekday(date.weekday())
}

fn day_type_for_date_or_now(date_opt: Option<&str>, now_ms: i64) -> String {
    if let Some(raw) = date_opt {
        if let Ok(date) = raw.trim().parse::<Date>() {
            return day_type_for_date(date).to_string();
        }
    }
    warsaw_time_bucket(now_ms).0
}

fn severity_rank(s: &str) -> u8 {
    match s {
        "blocking" => 3,
        "major" => 2,
        "minor" => 1,
        _ => 0,
    }
}

fn distance_meters_approx(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let dlat = (lat2 - lat1) * 111_320.0;
    let avg_lat_rad = ((lat1 + lat2) * 0.5).to_radians();
    let dlon = (lon2 - lon1) * 111_320.0 * avg_lat_rad.cos();
    (dlat * dlat + dlon * dlon).sqrt()
}

pub fn warsaw_time_bucket(now_ms: i64) -> (String, u8) {
    let dt = warsaw_datetime(now_ms);
    let day_type = day_type_for_date(dt.date());
    (day_type.to_string(), dt.hour() as u8)
}

pub fn warsaw_hour(now_ms: i64) -> u8 {
    warsaw_datetime(now_ms).hour() as u8
}

pub fn format_iso_utc(now_ms: i64) -> String {
    let ts = jiff::Timestamp::from_millisecond(now_ms).unwrap_or_else(|_| jiff::Timestamp::now());
    ts.strftime("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn round_coord(v: f64) -> f64 {
    (v * 100_000.0).round() / 100_000.0
}

/// Usuwa koncowy numer slupka (np. "pl. Grunwaldzki 02" -> "pl. Grunwaldzki"),
/// zeby nazwa wezla w eksportach Warstwy A byla stabilna miedzy zrzutami.
fn clean_hub_display_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() >= 2 {
        if let Some(last) = parts.last() {
            if last.len() <= 2 && last.chars().all(|c| c.is_ascii_digit()) {
                return parts[..parts.len() - 1].join(" ");
            }
        }
    }
    trimmed.to_string()
}

fn extract_rail_live_location(
    trip: &RailTripLive,
) -> (Option<String>, Option<String>, Option<String>) {
    let chosen = trip
        .last_confirmed_seq
        .and_then(|seq| trip.stops.iter().find(|s| s.seq == seq))
        .or_else(|| trip.stops.iter().rev().find(|s| s.confirmed))
        .or_else(|| {
            trip.stops
                .iter()
                .rev()
                .find(|s| s.station_name.is_some() || s.platform.is_some() || s.track.is_some())
        });
    let last_station = chosen
        .and_then(|s| s.station_name.clone())
        .or_else(|| trip.last_station.clone());
    let platform = chosen.and_then(|s| s.platform.clone());
    let track = chosen.and_then(|s| s.track.clone());
    (last_station, platform, track)
}

fn warsaw_datetime(now_ms: i64) -> jiff::ZonedDateTime {
    let ts = jiff::Timestamp::from_millisecond(now_ms).unwrap_or_else(|_| jiff::Timestamp::now());
    ts.in_tz("Europe/Warsaw")
        .unwrap_or_else(|_| ts.to_zoned_datetime(jiff::tz::TimeZone::UTC))
}

pub fn cell_coords(lat: f64, lon: f64) -> (i32, i32) {
    (
        (lat / CELL_LAT_STEP).floor() as i32,
        (lon / CELL_LON_STEP).floor() as i32,
    )
}

pub fn normalize_hub_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        let mapped = match ch {
            'ą' | 'Ą' => 'a',
            'ć' | 'Ć' => 'c',
            'ę' | 'Ę' => 'e',
            'ł' | 'Ł' => 'l',
            'ń' | 'Ń' => 'n',
            'ó' | 'Ó' => 'o',
            'ś' | 'Ś' => 's',
            'ź' | 'Ź' | 'ż' | 'Ż' => 'z',
            c if c.is_ascii_alphanumeric() => c.to_ascii_lowercase(),
            _ => ' ',
        };
        if mapped == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(mapped);
            prev_space = false;
        }
    }
    let trimmed = out.trim();
    // Obcinamy pojedynczy koncowy numer slupka (np. "rondo reagana 02" -> "rondo reagana"),
    // aby wspolne przystanki tworzyly jeden wezel komunikacyjny.
    let parts: Vec<&str> = trimmed.split(' ').collect();
    if parts.len() >= 2 {
        if let Some(last) = parts.last() {
            if last.len() <= 2 && last.chars().all(|c| c.is_ascii_digit()) {
                return parts[..parts.len() - 1].join(" ");
            }
        }
    }
    trimmed.to_string()
}

pub fn canonical_plk_trip_id(raw: &str) -> String {
    let mut trimmed = raw.trim();
    if let Some(idx) = trimmed.rfind("_LEG") {
        let suffix = &trimmed[idx + 4..];
        if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
            trimmed = &trimmed[..idx];
        }
    }
    // KD:T:2026:69558 -> PLK_KD_2026_69558
    if let Some(rest) = trimmed.strip_prefix("KD:T:").or_else(|| trimmed.strip_prefix("kd:t:")) {
        let segs: Vec<&str> = rest.split(':').collect();
        if segs.len() >= 2 {
            return format!("PLK_KD_{}_{}", segs[0], segs[1]);
        }
    }
    if let Some(pos) = trimmed.find(":PLK_") {
        return trimmed[pos + 1..].to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("pl:") {
        return rest.to_string();
    }
    trimmed.to_string()
}

pub fn extract_train_numbers(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for token in raw.split_whitespace() {
        let clean = token.trim();
        if clean.is_empty() {
            continue;
        }
        if clean.contains('/') {
            let parts: Vec<&str> = clean.split('/').collect();
            if parts.len() == 2 && parts[0].len() >= 3 && parts[0].chars().all(|c| c.is_ascii_digit())
            {
                out.push(parts[0].to_string());
                if parts[1].chars().all(|c| c.is_ascii_digit()) {
                    if parts[1].len() < parts[0].len() {
                        let prefix = &parts[0][..parts[0].len() - parts[1].len()];
                        out.push(format!("{prefix}{}", parts[1]));
                    } else {
                        out.push(parts[1].to_string());
                    }
                }
            }
        } else if (3..=6).contains(&clean.len()) && clean.chars().all(|c| c.is_ascii_digit()) {
            out.push(clean.to_string());
        }
    }
    out
}

fn update_in_memory_profile<K: Eq + std::hash::Hash>(
    map: &DashMap<K, HistoricalProfile>,
    key: K,
    pos_delay: f64,
    is_late: bool,
) {
    let late = if is_late { 1.0 } else { 0.0 };
    map.entry(key)
        .and_modify(|p| {
            p.sample_count += 1;
            let n = p.sample_count as f64;
            p.mean_delay_sec += (pos_delay - p.mean_delay_sec) / n;
            if pos_delay > p.p90_delay_sec {
                p.p90_delay_sec += 0.12 * (pos_delay - p.p90_delay_sec);
            } else {
                p.p90_delay_sec -= 0.015 * (p.p90_delay_sec - pos_delay);
            }
            p.late_rate += (late - p.late_rate) / n;
            p.ema_delay_sec = 0.92 * p.ema_delay_sec + 0.08 * pos_delay;
        })
        .or_insert(HistoricalProfile {
            sample_count: 1,
            mean_delay_sec: pos_delay,
            p90_delay_sec: pos_delay,
            late_rate: late,
            ema_delay_sec: pos_delay,
        });
}

fn update_in_memory_tracked_profile<K: Eq + std::hash::Hash>(
    map: &DashMap<K, TrackedProfile>,
    key: K,
    pos_delay: f64,
    is_late: bool,
    now_sec: i64,
) {
    let late = if is_late { 1.0 } else { 0.0 };
    map.entry(key)
        .and_modify(|p| {
            p.sample_count += 1;
            let n = p.sample_count as f64;
            p.mean_delay_sec += (pos_delay - p.mean_delay_sec) / n;
            if pos_delay > p.p90_delay_sec {
                p.p90_delay_sec += 0.12 * (pos_delay - p.p90_delay_sec);
            } else {
                p.p90_delay_sec -= 0.015 * (p.p90_delay_sec - pos_delay);
            }
            p.late_rate += (late - p.late_rate) / n;
            p.ema_delay_sec = 0.92 * p.ema_delay_sec + 0.08 * pos_delay;
            if now_sec > p.updated_at {
                p.updated_at = now_sec;
            }
        })
        .or_insert(TrackedProfile {
            profile: HistoricalProfile {
                sample_count: 1,
                mean_delay_sec: pos_delay,
                p90_delay_sec: pos_delay,
                late_rate: late,
                ema_delay_sec: pos_delay,
            },
            updated_at: now_sec,
        });
}

fn update_in_memory_rail_profile(
    map: &DashMap<RailProfileKey, RailHistoricalProfile>,
    key: RailProfileKey,
    pos_delay: f64,
    is_late: bool,
    cancelled: bool,
) {
    let late = if is_late { 1.0 } else { 0.0 };
    let canc = if cancelled { 1.0 } else { 0.0 };
    map.entry(key)
        .and_modify(|p| {
            p.sample_count += 1;
            let n = p.sample_count as f64;
            p.mean_delay_sec += (pos_delay - p.mean_delay_sec) / n;
            if pos_delay > p.p90_delay_sec {
                p.p90_delay_sec += 0.12 * (pos_delay - p.p90_delay_sec);
            } else {
                p.p90_delay_sec -= 0.015 * (p.p90_delay_sec - pos_delay);
            }
            p.late_rate += (late - p.late_rate) / n;
            p.cancel_rate += (canc - p.cancel_rate) / n;
            p.ema_delay_sec = 0.92 * p.ema_delay_sec + 0.08 * pos_delay;
        })
        .or_insert(RailHistoricalProfile {
            sample_count: 1,
            mean_delay_sec: pos_delay,
            p90_delay_sec: pos_delay,
            late_rate: late,
            cancel_rate: canc,
            ema_delay_sec: pos_delay,
        });
}

fn percentile_sorted(sorted: &[i32], p: f64) -> i32 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() - 1) as f64 * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn classify_severity(avg: i32, p90: i32, delayed_count: u32) -> &'static str {
    if (avg >= 420 && delayed_count >= 2) || (avg >= 540) || (p90 >= 720 && delayed_count >= 2) {
        "severe"
    } else if avg >= 240 || (p90 >= 420 && delayed_count >= 2) {
        "heavy"
    } else if avg >= 120 {
        "moderate"
    } else {
        "normal"
    }
}

fn compute_line_untracked_estimate(
    active_vehicles: u32,
    live_median: i32,
    hist: Option<&HistoricalProfile>,
) -> (i32, f32) {
    let mut num = 0.0_f64;
    let mut den = 0.0_f64;
    if active_vehicles >= 2 {
        let w = 0.72;
        num += (live_median as f64 * 0.85) * w;
        den += w;
    } else if active_vehicles == 1 {
        let w = 0.42;
        num += (live_median as f64 * 0.80) * w;
        den += w;
    }
    if let Some(p) = hist {
        if p.sample_count >= 12 {
            let w = if active_vehicles == 0 { 0.48 } else { 0.20 };
            num += p.shrunk_delay_sec() * w;
            den += w;
        }
    }
    if den <= 0.0 {
        return (0, 0.0);
    }
    let est = (num / den).round() as i32;
    let conf = den.min(0.92) as f32;
    if est < 90 || conf < 0.40 {
        (0, 0.0)
    } else {
        (est, conf)
    }
}

fn compute_transfer_buffer(p90_sec: i32, est_delay_sec: i32) -> i32 {
    let worst = p90_sec.max(est_delay_sec);
    if worst >= 480 {
        300
    } else if worst >= 240 {
        240
    } else if worst >= 120 {
        180
    } else {
        0
    }
}

fn compute_transfer_buffer_with_weather(
    p90_sec: i32,
    est_delay_sec: i32,
    weather_multiplier: f64,
) -> i32 {
    let base = compute_transfer_buffer(p90_sec, est_delay_sec);
    if base == 0 {
        return 0;
    }
    let mult = if weather_multiplier.is_finite() && weather_multiplier > 0.0 {
        weather_multiplier
    } else {
        1.0
    };
    ((base as f64) * mult)
        .round()
        .clamp(0.0, MAX_TRANSFER_BUFFER_SEC as f64) as i32
}

fn weighted_mean(samples: &[(i32, f64)]) -> Option<i32> {
    if samples.is_empty() {
        return None;
    }
    let mut s = 0.0;
    let mut w = 0.0;
    for &(v, weight) in samples {
        s += v as f64 * weight;
        w += weight;
    }
    if w <= 0.0 {
        None
    } else {
        Some((s / w).round() as i32)
    }
}

fn lookup_hub_delay(
    leg: &DelayEstimateLegInput,
    hubs_by_key: &HashMap<String, &HubDelaySummary>,
    zones: &[HeatmapZone],
) -> Option<i32> {
    let mut max_found: Option<i32> = None;
    for name_opt in [leg.from_stop.as_deref(), leg.to_stop.as_deref()] {
        if let Some(name) = name_opt {
            let key = normalize_hub_name(name);
            if let Some(hub) = hubs_by_key.get(&key) {
                max_found = Some(max_found.map_or(hub.avg_delay_sec, |m| m.max(hub.avg_delay_sec)));
            }
        }
    }
    if max_found.is_some() {
        return max_found;
    }
    for (lat_opt, lon_opt) in [(leg.from_lat, leg.from_lon), (leg.to_lat, leg.to_lon)] {
        if let (Some(lat), Some(lon)) = (lat_opt, lon_opt) {
            let (clat, clon) = cell_coords(lat, lon);
            let want = format!("cell:{clat}:{clon}");
            if let Some(z) = zones.iter().find(|z| z.id == want) {
                max_found = Some(max_found.map_or(z.avg_delay_sec, |m| m.max(z.avg_delay_sec)));
            }
        }
    }
    max_found
}

/// Wykrywa nazwy zajezdni i kursow technicznych/zjazdowych po normalizacji polskich znakow.
pub fn is_depot_label(raw: &str) -> bool {
    let norm = normalize_hub_name(raw);
    if norm.is_empty() {
        return false;
    }
    if norm.contains("zajezdni")
        || norm.contains("przejazd techniczny")
        || norm.contains("kurs techniczny")
        || norm.contains("kurs sluzbowy")
        || norm.contains("przejazd sluzbowy")
        || norm.contains("baza mpk")
        || norm.contains("baza ztm")
        || norm.contains("baza mzk")
        || norm.contains("baza pkm")
        || norm.contains("baza autobusowa")
        || norm.contains("baza tramwajowa")
        || norm.contains("poza trasa")
        || norm.contains("brak pasazerow")
        || norm.contains("bez pasazerow")
        || norm.contains("out of service")
        || norm.contains("not in service")
        || norm.contains("stacja postojowa")
        || norm.contains("tor postojowy")
        || norm.contains("stacja obslugi")
        || norm.contains("wyjazd z ")
        || norm.contains("wyjazd do ")
        || norm.contains("zjazd do ")
    {
        return true;
    }
    norm.split_whitespace().any(|tok| {
        matches!(
            tok,
            "zaj"
                | "zajezd"
                | "zjazd"
                | "zjazdowy"
                | "zjazdowa"
                | "zjazdowe"
                | "wyjazd"
                | "wyjazdowy"
                | "wyjazdowa"
                | "depot"
                | "betriebshof"
                | "betriebsfahrt"
                | "dienstfahrt"
        )
    })
}

fn is_depot_or_out_of_service(v: &VehicleSnapshot) -> bool {
    if v.headsign.as_deref().map(is_depot_label).unwrap_or(false) {
        return true;
    }
    if v.current_stop.as_deref().map(is_depot_label).unwrap_or(false) {
        return true;
    }
    if v.next_stop.as_deref().map(is_depot_label).unwrap_or(false) {
        return true;
    }
    if v.upcoming_stops
        .first()
        .map(|s| is_depot_label(&s.name))
        .unwrap_or(false)
    {
        return true;
    }
    if v.upcoming_stops.len() <= 2
        && v.upcoming_stops
            .last()
            .map(|s| is_depot_label(&s.name))
            .unwrap_or(false)
    {
        return true;
    }
    false
}

/// Prawda, gdy pojazd stoi na koncowce lub petli (wszystkie upcoming_stops wskazuja
/// ten sam przystanek zgodny z headsignem albo pojedynczy przystanek bez headsignu).
fn is_final_stop_only(v: &VehicleSnapshot) -> bool {
    if v.upcoming_stops.is_empty() {
        return false;
    }
    let first_norm = normalize_hub_name(&v.upcoming_stops[0].name);
    if first_norm.is_empty() {
        return false;
    }
    let all_same = v
        .upcoming_stops
        .iter()
        .all(|s| normalize_hub_name(&s.name) == first_norm);
    if !all_same {
        return false;
    }
    match v.headsign.as_deref().map(normalize_hub_name) {
        Some(ref hs) if !hs.is_empty() => {
            hs == &first_norm || first_norm.starts_with(hs) || hs.starts_with(&first_norm)
        }
        _ => v.upcoming_stops.len() == 1,
    }
}

fn resolve_bottleneck_segment(
    prev_stop: Option<&str>,
    cur_stop: Option<&str>,
    next_stop: Option<&str>,
    lat: f64,
    lon: f64,
) -> (String, String, Option<String>, Option<String>) {
    if let (Some(from), Some(to)) = (prev_stop, cur_stop) {
        let from_norm = normalize_hub_name(from);
        let to_norm = normalize_hub_name(to);
        if !from_norm.is_empty() && !to_norm.is_empty() && from_norm != to_norm {
            return (
                format!("seg:{from_norm}->{to_norm}"),
                format!("{from} \u{2192} {to}"),
                Some(from.to_string()),
                Some(to.to_string()),
            );
        }
    }
    if let (Some(from), Some(to)) = (cur_stop, next_stop) {
        let from_norm = normalize_hub_name(from);
        let to_norm = normalize_hub_name(to);
        if !from_norm.is_empty() && !to_norm.is_empty() && from_norm != to_norm {
            return (
                format!("seg:{from_norm}->{to_norm}"),
                format!("{from} \u{2192} {to}"),
                Some(from.to_string()),
                Some(to.to_string()),
            );
        }
    }
    if let Some(stop) = cur_stop {
        let norm = normalize_hub_name(stop);
        if !norm.is_empty() {
            return (format!("stop:{norm}"), stop.to_string(), Some(stop.to_string()), None);
        }
    }
    let (clat, clon) = cell_coords(lat, lon);
    (
        format!("cell:{clat}:{clon}"),
        format!("{lat:.4}, {lon:.4}"),
        None,
        None,
    )
}

fn direction_from_vehicle(v: &VehicleSnapshot) -> (Option<String>, Option<String>) {
    let Some(raw) = v.headsign.as_deref() else {
        return (None, None);
    };
    let norm = normalize_hub_name(raw);
    if norm.len() >= 2 {
        (Some(norm), Some(clean_hub_display_name(raw)))
    } else {
        (None, None)
    }
}

fn hub_from_vehicle(v: &VehicleSnapshot) -> (Option<String>, Option<String>) {
    let raw = v
        .current_stop
        .as_deref()
        .or(v.next_stop.as_deref())
        .or_else(|| v.upcoming_stops.first().map(|s| s.name.as_str()));
    match raw {
        Some(name) => {
            if is_depot_label(name) {
                return (None, None);
            }
            let norm = normalize_hub_name(name);
            if norm.len() >= 2 {
                (Some(norm), Some(name.trim().to_string()))
            } else {
                (None, None)
            }
        }
        None => (None, None),
    }
}

fn lower_median(sorted: &[i32]) -> i32 {
    if sorted.is_empty() {
        return 0;
    }
    sorted[(sorted.len() - 1) / 2]
}

fn rounded_mean(values: &[i32]) -> i32 {
    if values.is_empty() {
        return 0;
    }
    (values.iter().map(|&d| d as f64).sum::<f64>() / values.len() as f64).round() as i32
}

fn top_line_names(lines: HashMap<String, u32>, limit: usize) -> Vec<String> {
    let mut lines: Vec<(String, u32)> = lines.into_iter().collect();
    lines.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    lines.into_iter().take(limit).map(|(l, _)| l).collect()
}

fn index_hubs_by_key(hubs: &[HubDelaySummary]) -> HashMap<String, &HubDelaySummary> {
    hubs.iter()
        .map(|h| (h.id.trim_start_matches("hub:").to_string(), h))
        .collect()
}

fn wrapped_time_diff(a: i32, b: i32) -> i32 {
    let a = a.rem_euclid(86_400);
    let b = b.rem_euclid(86_400);
    let direct = (a - b).abs();
    direct.min(86_400 - direct)
}

pub(crate) fn wrapped_time_delta(a: i32, b: i32) -> i32 {
    let delta = (a - b).rem_euclid(86_400);
    if delta > 43_200 {
        delta - 86_400
    } else {
        delta
    }
}

pub(crate) fn parse_iso_sec_of_day(iso: &str) -> Option<i32> {
    let trimmed = iso.trim();
    if let Ok(ts) = trimmed.parse::<jiff::Timestamp>() {
        let dt = ts
            .in_tz("Europe/Warsaw")
            .unwrap_or_else(|_| ts.to_zoned_datetime(jiff::tz::TimeZone::UTC));
        return Some(dt.hour() as i32 * 3600 + dt.minute() as i32 * 60 + dt.second() as i32);
    }
    let time_part = trimmed.split('T').nth(1).unwrap_or(trimmed);
    let clean = time_part
        .split(['+', '-', 'Z'])
        .next()
        .unwrap_or(time_part);
    let mut parts = clean.split(':');
    let h: i32 = parts.next()?.parse().ok()?;
    let m: i32 = parts.next()?.parse().ok()?;
    let s: i32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    Some(h * 3600 + m * 60 + s)
}

fn best_rail_stop_match<'a>(
    stops: &'a [crate::models::RailStopUpdate],
    sched_sec: i32,
    is_departure: bool,
) -> Option<(&'a crate::models::RailStopUpdate, i32)> {
    let mut best: Option<(&crate::models::RailStopUpdate, i32, i32)> = None;
    for st in stops {
        let iso = if is_departure {
            st.dep.as_deref().or(st.arr.as_deref())
        } else {
            st.arr.as_deref().or(st.dep.as_deref())
        };
        let Some(actual) = iso.and_then(parse_iso_sec_of_day) else {
            continue;
        };
        let signed = ((actual - sched_sec.rem_euclid(86_400) + 129_600).rem_euclid(86_400)) - 43_200;
        if signed.abs() > MAX_RAIL_DELAY_SEC {
            continue;
        }
        let score = signed.abs();
        if best.map_or(true, |(_, _, bscore)| score < bscore) {
            best = Some((st, signed, score));
        }
    }
    best.map(|(st, delta, _)| (st, delta))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::UpcomingStop;

    fn sample_vehicle(
        city: &str,
        id: &str,
        line: &str,
        lat: f64,
        lon: f64,
        delay: i32,
        stop: Option<&str>,
        now_ms: i64,
    ) -> VehicleSnapshot {
        VehicleSnapshot {
            city: city.to_string(),
            vehicle_id: id.to_string(),
            line: line.to_string(),
            mode: "tram".to_string(),
            lat,
            lon,
            bearing: Some(90.0),
            delay_sec: Some(delay),
            timestamp_ms: now_ms,
            headsign: Some("Biskupin".to_string()),
            brigade: None,
            model: None,
            agency: None,
            current_stop: stop.map(|s| s.to_string()),
            next_stop: None,
            upcoming_stops: vec![UpcomingStop {
                name: stop.unwrap_or("Rondo Reagana").to_string(),
                sched_sec: 43_200,
            }],
            source: "zbiorkom".to_string(),
            is_rail: false,
        }
    }

    #[test]
    fn normalize_merges_polish_chars_and_platform_numbers() {
        assert_eq!(normalize_hub_name("Rondo Reagana 02"), "rondo reagana");
        assert_eq!(normalize_hub_name("Żółkiewskiego 1"), "zolkiewskiego");
        assert_eq!(normalize_hub_name("Dworzec Główny"), "dworzec glowny");
    }

    #[test]
    fn canonical_plk_id_handles_prefixes_and_legs() {
        assert_eq!(canonical_plk_trip_id("pl:PLK_IC_123_LEG1"), "PLK_IC_123");
        assert_eq!(canonical_plk_trip_id("KD:T:2026:69558"), "PLK_KD_2026_69558");
        assert_eq!(canonical_plk_trip_id("KML:PLK_KML_99"), "PLK_KML_99");
    }

    #[test]
    fn parse_iso_converts_timezone_to_warsaw_and_handles_midnight_margin() {
        assert_eq!(parse_iso_sec_of_day("2026-01-15T11:00:00Z"), Some(12 * 3600));
        assert_eq!(parse_iso_sec_of_day("2026-07-15T10:00:00Z"), Some(12 * 3600));
        assert_eq!(
            parse_iso_sec_of_day("2026-01-15T13:00:00+02:00"),
            Some(12 * 3600)
        );
        assert_eq!(parse_iso_sec_of_day("12:34:56"), Some(12 * 3600 + 34 * 60 + 56));
        assert_eq!(wrapped_time_delta(120, 23 * 3600 + 55 * 60), 420);
        assert_eq!(wrapped_time_delta(13 * 3600 + 300, 13 * 3600 + 600), -300);
    }

    #[test]
    fn viewport_filtering_and_heatmap_work_correctly() {
        let now_ms = 1_795_518_000_000;
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        engine.ingest_city_vehicles(
            "wroclaw",
            vec![
                sample_vehicle("wroclaw", "v1", "4", 51.111, 17.061, 420, Some("Rondo Reagana 01"), now_ms),
                sample_vehicle("wroclaw", "v2", "10", 51.1112, 17.0612, 480, Some("Rondo Reagana 02"), now_ms),
                sample_vehicle("wroclaw", "v3", "145", 51.200, 17.200, 30, Some("Psie Pole"), now_ms),
            ],
            false,
            now_ms,
        );

        let bbox = Bbox::parse("17.04,51.10,17.08,51.13").unwrap();
        let res = engine.query_vehicles("wroclaw", Some(bbox), None, None, false, None, now_ms, 60);
        assert_eq!(res.vehicles.len(), 2);
        assert_eq!(res.total_in_city, 3);
        assert!(res.boosted);

        let hm = engine.query_heatmap("wroclaw", Some(bbox), now_ms);
        assert_eq!(hm.zones.len(), 1);
        assert_eq!(hm.zones[0].severity, "severe");
        assert_eq!(hm.hubs.len(), 1);
        assert_eq!(hm.hubs[0].name, "Rondo Reagana 01");
        assert_eq!(hm.hubs[0].delayed_count, 2);
    }

    #[test]
    fn estimates_untracked_leg_from_same_line_and_hub_congestion() {
        let now_ms = 1_795_518_000_000;
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        engine.ingest_city_vehicles(
            "wroclaw",
            vec![
                sample_vehicle("wroclaw", "v1", "D", 51.111, 17.061, 360, Some("Plac Grunwaldzki"), now_ms),
                sample_vehicle("wroclaw", "v2", "D", 51.112, 17.062, 420, Some("Plac Grunwaldzki"), now_ms),
            ],
            false,
            now_ms,
        );

        let req = DelayEstimateRequest {
            city: "wroclaw".to_string(),
            date: None,
            legs: vec![DelayEstimateLegInput {
                id: "leg-1".to_string(),
                mode: "bus".to_string(),
                line: Some("D".to_string()),
                trip_id: None,
                train_number: None,
                direction: Some("Biskupin".to_string()),
                from_stop: Some("Plac Grunwaldzki".to_string()),
                to_stop: Some("Krzyki".to_string()),
                from_lat: Some(51.111),
                from_lon: Some(17.061),
                to_lat: None,
                to_lon: None,
                // Inna godzina niz v1/v2 (43200), wiec nie lapie bezposredniego GPS.
                scheduled_departure_sec: Some(46_800),
                scheduled_arrival_sec: Some(48_000),
            }],
        };

        let out = engine.estimate_legs(&req, now_ms);
        assert_eq!(out.legs.len(), 1);
        assert_eq!(out.legs[0].status, "estimated");
        assert_eq!(out.legs[0].source, "blended");
        assert!(out.legs[0].delay_sec >= 240);
        assert!(out.legs[0].confidence >= 0.7);
    }

    #[test]
    fn detects_tram_stall_anomaly_and_ignores_on_time_terminus_layover() {
        let t0 = 1_795_518_000_000;
        let t1 = t0 + 210_000; // 3.5 min pozniej
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        // Scenariusz 1: 2 tramwaje stoja na petli (delay = 0) -> brak falszywego alarmu.
        let layover = vec![
            sample_vehicle("wroclaw", "t1", "4", 51.105, 17.105, 0, Some("Biskupin"), t0),
            sample_vehicle("wroclaw", "t2", "10", 51.1051, 17.1051, 20, Some("Biskupin"), t0),
        ];
        engine.ingest_city_vehicles("wroclaw", layover.clone(), false, t0);
        let layover_t1: Vec<_> = layover
            .into_iter()
            .map(|mut v| {
                v.timestamp_ms = t1;
                v
            })
            .collect();
        engine.ingest_city_vehicles("wroclaw", layover_t1, false, t1);
        assert!(engine.query_anomalies("wroclaw", t1).anomalies.is_empty());

        // Scenariusz 2: 2 tramwaje stoja w miejscu na trasie i nabijaja opoznienie -> zator tramwajowy!
        let jam_t0 = vec![
            sample_vehicle("wroclaw", "j1", "4", 51.111, 17.061, 360, Some("Rondo Reagana"), t0),
            sample_vehicle("wroclaw", "j2", "10", 51.1111, 17.0612, 420, Some("Rondo Reagana"), t0),
        ];
        engine.ingest_city_vehicles("wroclaw", jam_t0, false, t0);
        let jam_t1 = vec![
            sample_vehicle("wroclaw", "j1", "4", 51.11105, 17.06102, 540, Some("Rondo Reagana"), t1),
            sample_vehicle("wroclaw", "j2", "10", 51.11112, 17.06121, 600, Some("Rondo Reagana"), t1),
        ];
        engine.ingest_city_vehicles("wroclaw", jam_t1, false, t1);

        let res = engine.query_anomalies("wroclaw", t1);
        assert_eq!(res.anomalies.len(), 1);
        assert_eq!(res.anomalies[0].kind, "tram_stall");
        assert_eq!(res.anomalies[0].stalled_vehicles, 2);
        assert_eq!(res.anomalies[0].location_name, "Rondo Reagana");
    }

    #[test]
    fn ignores_depot_returns_and_stale_final_stop_sessions_and_dedupes_hubs() {
        let t0 = 1_795_518_000_000;
        let t1 = t0 + 210_000;
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        assert!(is_depot_label("Zajezdnia Ołbin"));
        assert!(is_depot_label("Zajezdnia Borek"));
        assert!(is_depot_label("Zajezdnia Tyska"));
        assert!(is_depot_label("Zajezdnia Pogodno"));
        assert!(is_depot_label("Zaj. Woronicza"));
        assert!(is_depot_label("Zaj. Borek"));
        assert!(is_depot_label("Zjazd do zajezdni"));
        assert!(is_depot_label("Kurs zjazdowy"));
        assert!(is_depot_label("Wyjazd z zajezdni"));
        assert!(is_depot_label("Przejazd techniczny"));
        assert!(is_depot_label("Poza trasą"));
        assert!(is_depot_label("Out of service"));
        assert!(is_depot_label("Tram Depot"));
        assert!(is_depot_label("Betriebsfahrt"));
        assert!(!is_depot_label("Rondo Reagana"));
        assert!(!is_depot_label("Arkady (Capitol)"));
        assert!(!is_depot_label("Dworzec Główny"));
        assert!(!is_depot_label("Zajęcza"));
        assert!(!is_depot_label("Zajazd pod Dębem"));

        // Pojedyncza martwa sesja (48 min) obok 1 normalnego tramwaju (3 min) nie tworzy korka.
        let outlier_engine = AnalyticsEngine::new(LoadedProfiles::default());
        let outlier_t0 = vec![
            sample_vehicle("wroclaw", "o1", "8", 51.12386, 17.04269, 2880, Some("Nowowiejska"), t0),
            sample_vehicle("wroclaw", "o2", "24", 51.12389, 17.04265, 180, Some("Nowowiejska"), t0),
        ];
        outlier_engine.ingest_city_vehicles("wroclaw", outlier_t0, false, t0);
        let outlier_t1 = vec![
            sample_vehicle("wroclaw", "o1", "8", 51.12386, 17.04269, 3090, Some("Nowowiejska"), t1),
            sample_vehicle("wroclaw", "o2", "24", 51.12392, 17.04261, 180, Some("Nowowiejska"), t1),
        ];
        outlier_engine.ingest_city_vehicles("wroclaw", outlier_t1, false, t1);
        assert!(outlier_engine.query_anomalies("wroclaw", t1).anomalies.is_empty());

        // Zduplikowany przystanek koncowy (upcoming_stops.len() == 2) z headsignem rownym przystankowi
        // nie powinien tworzyc falszywego zatoru na petli.
        let mut loop_t0 = vec![
            sample_vehicle("warszawa", "l1", "712", 52.29188, 20.93089, 1320, Some("Metro Młociny"), t0),
            sample_vehicle("warszawa", "l2", "114", 52.29190, 20.93091, 900, Some("Metro Młociny"), t0),
        ];
        for v in &mut loop_t0 {
            v.headsign = Some("Metro Młociny".to_string());
            v.upcoming_stops = vec![
                UpcomingStop { name: "Metro Młociny".to_string(), sched_sec: 12 * 3600 },
                UpcomingStop { name: "Metro Młociny".to_string(), sched_sec: 12 * 3600 + 60 },
            ];
        }
        outlier_engine.ingest_city_vehicles("warszawa", loop_t0.clone(), false, t0);
        let loop_t1: Vec<_> = loop_t0
            .into_iter()
            .map(|mut v| {
                v.timestamp_ms = t1;
                v.delay_sec = v.delay_sec.map(|d| d + 210);
                v
            })
            .collect();
        outlier_engine.ingest_city_vehicles("warszawa", loop_t1, false, t1);
        assert!(outlier_engine.query_anomalies("warszawa", t1).anomalies.is_empty());

        // Pojazdy zjazdowe z duzym opoznieniem i postojem nie tworza anomalii ani profili.
        let mut depot_t0 = vec![
            sample_vehicle("wroclaw", "d1", "13", 51.1252, 17.0418, 540, Some("Zajezdnia Ołbin"), t0),
            sample_vehicle("wroclaw", "d2", "22", 51.1253, 17.0419, 660, Some("Zajezdnia Ołbin"), t0),
            sample_vehicle("wroclaw", "d3", "19", 51.0788, 17.0060, 840, Some("Zajezdnia Borek"), t0),
            sample_vehicle("wroclaw", "d4", "23", 51.0789, 17.0061, 900, Some("Zajezdnia Borek"), t0),
        ];
        depot_t0[0].headsign = Some("Zajezdnia Ołbin".to_string());
        depot_t0[1].headsign = Some("Zjazd do zajezdni".to_string());
        depot_t0[2].headsign = Some("Zajezdnia Borek".to_string());
        depot_t0[3].headsign = Some("Zajezdnia Borek".to_string());
        engine.ingest_city_vehicles("wroclaw", depot_t0.clone(), false, t0);
        let depot_t1: Vec<_> = depot_t0
            .into_iter()
            .map(|mut v| {
                v.timestamp_ms = t1;
                v.delay_sec = v.delay_sec.map(|d| d + 210);
                v
            })
            .collect();
        engine.ingest_city_vehicles("wroclaw", depot_t1, false, t1);
        assert!(engine.query_anomalies("wroclaw", t1).anomalies.is_empty());
        assert!(engine.query_heatmap("wroclaw", None, t1).hubs.is_empty());
        assert!(engine.drain_persistence_batch().lines.is_empty());

        // Pojazdy na ostatnim przystanku (upcoming_stops == 1 oraz nazwa zgodna z headsign)
        // z duzym dodatnim opoznieniem nie powinny wywolywac tram_stall ani zatruwac profili historycznych.
        let mut final_t0 = vec![
            sample_vehicle("krakow", "f1", "18", 50.012, 19.892, 540, Some("Czerwone Maki P+R"), t0),
            sample_vehicle("krakow", "f2", "12", 50.0121, 19.8921, 480, Some("Czerwone Maki P+R"), t0),
        ];
        for v in &mut final_t0 {
            v.headsign = Some("Czerwone Maki P+R".to_string());
            v.upcoming_stops = vec![UpcomingStop {
                name: "Czerwone Maki P+R".to_string(),
                sched_sec: 12 * 3600,
            }];
        }
        engine.ingest_city_vehicles("krakow", final_t0.clone(), false, t0);
        let final_t1: Vec<_> = final_t0
            .into_iter()
            .map(|mut v| {
                v.timestamp_ms = t1;
                v.delay_sec = v.delay_sec.map(|d| d + 210);
                v
            })
            .collect();
        engine.ingest_city_vehicles("krakow", final_t1, false, t1);
        assert!(engine.query_anomalies("krakow", t1).anomalies.is_empty());
        let batch_t1 = engine.drain_persistence_batch();
        // Po 3.5 min postoju na ostatnim przystanku probka z t1 zostaje odrzucona z historii.
        assert!(
            batch_t1
                .hubs
                .iter()
                .filter(|h| h.city == "krakow" && h.hub_key == "czerwone maki p+r")
                .count()
                <= 2
        );

        // Stara niezamknieta sesja po kursie (1 przystanek zgodny z headsign, opoznienie >= 900 s) jest od razu odrzucana.
        let mut stale = sample_vehicle("krakow", "f3", "18", 50.0122, 19.8922, 1200, Some("Czerwone Maki P+R"), t1);
        stale.headsign = Some("Czerwone Maki P+R".to_string());
        stale.upcoming_stops = vec![UpcomingStop {
            name: "Czerwone Maki P+R".to_string(),
            sched_sec: 11 * 3600,
        }];
        engine.ingest_city_vehicles("krakow", vec![stale], false, t1);
        assert!(engine.drain_persistence_batch().lines.is_empty());

        // Dwie sasiednie komorki siatki z tym samym wezlem scalaja sie w jedna anomalie.
        let split_t0 = vec![
            sample_vehicle("poznan", "p1", "1", 52.4000, 16.9249, 420, Some("Most Teatralny"), t0),
            sample_vehicle("poznan", "p2", "2", 52.4001, 16.9249, 460, Some("Most Teatralny"), t0),
            sample_vehicle("poznan", "p3", "1", 52.4000, 16.9252, 540, Some("Most Teatralny"), t0),
            sample_vehicle("poznan", "p4", "2", 52.4001, 16.9252, 580, Some("Most Teatralny"), t0),
        ];
        engine.ingest_city_vehicles("poznan", split_t0.clone(), false, t0);
        let split_t1: Vec<_> = split_t0
            .into_iter()
            .map(|mut v| {
                v.timestamp_ms = t1;
                v
            })
            .collect();
        engine.ingest_city_vehicles("poznan", split_t1, false, t1);
        let poznan_anoms = engine.query_anomalies("poznan", t1).anomalies;
        assert_eq!(poznan_anoms.len(), 1);
        assert_eq!(poznan_anoms[0].location_name, "Most Teatralny");
        assert!(poznan_anoms[0].avg_delay_sec >= 540);
    }

    #[test]
    fn route_insights_reports_ready_only_with_sufficient_data_and_evaluates_transfers() {
        let now_ms = 1_795_518_000_000;
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        let req = RouteInsightsRequest {
            city: "wroclaw".to_string(),
            date: None,
            departure_sec: 13 * 3600,
            legs: vec![
                DelayEstimateLegInput {
                    id: "l1".to_string(),
                    mode: "tram".to_string(),
                    line: Some("4".to_string()),
                    trip_id: None,
                    train_number: None,
                    direction: Some("Biskupin".to_string()),
                    from_stop: Some("Rynek".to_string()),
                    to_stop: Some("Rondo Reagana".to_string()),
                    from_lat: None,
                    from_lon: None,
                    to_lat: None,
                    to_lon: None,
                    scheduled_departure_sec: Some(13 * 3600),
                    scheduled_arrival_sec: Some(13 * 3600 + 600),
                },
                DelayEstimateLegInput {
                    id: "l2".to_string(),
                    mode: "bus".to_string(),
                    line: Some("D".to_string()),
                    trip_id: None,
                    train_number: None,
                    direction: Some("Krzyki".to_string()),
                    from_stop: Some("Rondo Reagana".to_string()),
                    to_stop: Some("Krzyki".to_string()),
                    from_lat: None,
                    from_lon: None,
                    to_lat: None,
                    to_lon: None,
                    // Ciasna przesiadka: tylko 4 min zapasu (240s).
                    scheduled_departure_sec: Some(13 * 3600 + 840),
                    scheduled_arrival_sec: Some(13 * 3600 + 1800),
                },
            ],
        };

        // Bez danych -> ready = false (karta ukryta).
        let empty = engine.query_route_insights(&req, now_ms);
        assert!(!empty.ready);

        // Po zasileniu historia demo -> ready = true, 5 godzin w profilu, wykryta ciasna przesiadka.
        engine.seed_demo_data(now_ms);
        let filled = engine.query_route_insights(&req, now_ms);
        assert!(filled.ready);
        assert_eq!(filled.hourly_profile.len(), 5);
        assert!(filled.hourly_profile.iter().any(|p| p.is_departure_hour));
        assert!(!filled.transfer_risks.is_empty());
    }

    #[test]
    fn polish_public_holidays_are_classified_as_sunday() {
        // Stale swieta (np. Nowy Rok, 3 Maja, 11 Listopada).
        assert_eq!(day_type_for_date_or_now(Some("2026-01-01"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-01-06"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-05-01"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-11-11"), 0), "sunday");

        // Wigilia wolna ustawowo od 2025 roku.
        assert_eq!(day_type_for_date_or_now(Some("2025-12-24"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-12-24"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2024-12-24"), 0), "weekday");

        // Ruchome swieta w 2026: Wielkanoc 5.04, Poniedzialek 6.04, Zielone Swiatki 24.05, Boze Cialo 4.06.
        assert_eq!(day_type_for_date_or_now(Some("2026-04-05"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-04-06"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-05-24"), 0), "sunday");
        assert_eq!(day_type_for_date_or_now(Some("2026-06-04"), 0), "sunday");

        // Zwykly dzien roboczy (sroda 2026-06-03) i sobota (2026-06-06).
        assert_eq!(day_type_for_date_or_now(Some("2026-06-03"), 0), "weekday");
        assert_eq!(day_type_for_date_or_now(Some("2026-06-06"), 0), "saturday");

        // warsaw_time_bucket na Boze Cialo 2026-06-04 10:00 CEST (08:00 UTC).
        let corpus_christi_ms = "2026-06-04T08:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        assert_eq!(warsaw_time_bucket(corpus_christi_ms), ("sunday".to_string(), 10));
    }

    #[test]
    fn stationary_vehicle_anti_bias_throttles_history_and_skips_terminus_layover() {
        let t0 = "2026-06-03T08:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        // Autobus stoi na petli przez 16 minut z delay = 10 s (<= 30 s).
        for min in 0..=16_i64 {
            let ts = t0 + min * 60_000;
            let mut v = sample_vehicle("wroclaw", "bus-1", "D", 51.105, 17.105, 10, Some("Krzyki"), ts);
            v.mode = "bus".to_string();
            engine.ingest_city_vehicles("wroclaw", vec![v], false, ts);
        }

        // Oczekiwane probki historyczne: t=0, t=5, t=10 (lacznie 3); przy t=11..16 (postoj > 10 min, delay <= 30) pominiete.
        let batch = engine.drain_persistence_batch();
        assert_eq!(batch.lines.len(), 3);

        // Gdy pojazd odjedzie o > 40 m (ok. 110 m na polnoc), zapis historyczny wznawia sie od razu.
        let ts_move = t0 + 17 * 60_000;
        let mut moved = sample_vehicle("wroclaw", "bus-1", "D", 51.106, 17.105, 240, Some("Powstancow"), ts_move);
        moved.mode = "bus".to_string();
        engine.ingest_city_vehicles("wroclaw", vec![moved], false, ts_move);
        assert_eq!(engine.drain_persistence_batch().lines.len(), 1);

        // Pojazd stojacy > 10 min w realnym zatorze (delay = 420 s > 30 s) nadal probkuje co 5 min.
        for min in 0..=16_i64 {
            let ts = t0 + (30 + min) * 60_000;
            let v = sample_vehicle("wroclaw", "tram-jam", "4", 51.111, 17.061, 420, Some("Rondo Reagana"), ts);
            engine.ingest_city_vehicles("wroclaw", vec![v], false, ts);
        }
        // t=0, 5, 10, 15 -> 4 probki historyczne (nie 17).
        assert_eq!(engine.drain_persistence_batch().lines.len(), 4);
    }

    #[test]
    fn exports_layer_a_and_layer_b_in_expected_camel_case_contract() {
        let now_ms = "2026-06-03T14:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        let mut loaded = LoadedProfiles::default();
        loaded.lines.insert(
            ("wroclaw".to_string(), "D".to_string(), "weekday".to_string(), 16),
            HistoricalProfile {
                sample_count: 64,
                mean_delay_sec: 240.0,
                p90_delay_sec: 480.0,
                late_rate: 0.62,
                ema_delay_sec: 240.0,
            },
        );
        // Ponizej minSamples=3, wiec powinno zostac odfiltrowane.
        loaded.lines.insert(
            ("wroclaw".to_string(), "N".to_string(), "weekday".to_string(), 16),
            HistoricalProfile {
                sample_count: 2,
                mean_delay_sec: 120.0,
                p90_delay_sec: 200.0,
                late_rate: 0.5,
                ema_delay_sec: 120.0,
            },
        );
        loaded.hubs.insert(
            ("wroclaw".to_string(), "pl grunwaldzki".to_string(), "weekday".to_string(), 16),
            HistoricalProfile {
                sample_count: 55,
                mean_delay_sec: 210.0,
                p90_delay_sec: 420.0,
                late_rate: 0.45,
                ema_delay_sec: 210.0,
            },
        );
        loaded.hub_meta.insert(
            ("wroclaw".to_string(), "pl grunwaldzki".to_string()),
            ("pl. Grunwaldzki".to_string(), 51.1112, 17.0604),
        );
        loaded.rails.insert(
            ("KD".to_string(), "69102".to_string(), "weekday".to_string(), 16),
            RailHistoricalProfile {
                sample_count: 18,
                mean_delay_sec: 240.0,
                p90_delay_sec: 540.0,
                late_rate: 0.45,
                cancel_rate: 0.02,
                ema_delay_sec: 240.0,
            },
        );
        loaded.rails.insert(
            ("KD".to_string(), "*".to_string(), "weekday".to_string(), 16),
            RailHistoricalProfile {
                sample_count: 120,
                mean_delay_sec: 180.0,
                p90_delay_sec: 480.0,
                late_rate: 0.30,
                cancel_rate: 0.01,
                ema_delay_sec: 180.0,
            },
        );

        let engine = AnalyticsEngine::new(loaded);
        let mut bus_v = sample_vehicle("wroclaw", "v1", "D", 51.1112, 17.0604, 360, Some("pl. Grunwaldzki 01"), now_ms);
        bus_v.mode = "bus".to_string();
        let mut bus_v2 = sample_vehicle("wroclaw", "v2", "D", 51.1113, 17.0605, 420, Some("pl. Grunwaldzki 02"), now_ms);
        bus_v2.mode = "bus".to_string();
        engine.ingest_city_vehicles("wroclaw", vec![bus_v, bus_v2], false, now_ms);

        // Layer A: miasto
        let city_a = engine.export_city_delay_profiles("wroclaw", now_ms);
        let city_a_json = serde_json::to_value(&city_a).unwrap();
        assert_eq!(city_a_json["schemaVersion"], 1);
        assert_eq!(city_a_json["minSamples"], 3);
        assert!(city_a_json["lines"]["D"].is_object());
        assert_eq!(city_a_json["lines"]["D"]["mode"], "bus");
        assert!(city_a_json["lines"].get("N").is_none());
        assert_eq!(city_a_json["hubs"]["pl grunwaldzki"]["name"], "pl. Grunwaldzki");

        // Layer A: kolej (carriers + trains)
        let rail_a = engine.export_rail_delay_profiles(now_ms);
        let rail_a_json = serde_json::to_value(&rail_a).unwrap();
        assert_eq!(rail_a_json["schemaVersion"], 1);
        assert!(rail_a_json["carriers"]["KD"]["buckets"]["weekday"]["16"].is_array());
        assert_eq!(rail_a_json["trains"]["KD:69102"]["agency"], "KD");
        assert_eq!(rail_a_json["trains"]["KD:69102"]["trainKey"], "69102");

        // Layer B: miasto (camelCase, brak prefiksu "hub:")
        let city_b = engine.export_city_live_delays("wroclaw", now_ms, 180);
        let city_b_json = serde_json::to_value(&city_b).unwrap();
        assert_eq!(city_b_json["schemaVersion"], 1);
        assert_eq!(city_b_json["ttlSec"], 180);
        assert_eq!(city_b_json["activeVehicles"], 2);
        assert_eq!(city_b_json["lines"][0]["line"], "D");
        assert!(city_b_json["lines"][0]["avgDelaySec"].is_i64());
        assert!(city_b_json["lines"][0]["recommendedTransferBufferSec"].is_i64());
        assert_eq!(city_b_json["hubs"][0]["id"], "pl grunwaldzki");
        // Eksport do R2 nie moze wyzwalac demand-driven boostu.
        assert!(!engine.is_city_boosted("wroclaw", now_ms, 75));

        // Layer B: kolej (tylko pociagi z delaySec >= 120 || cancelled || detour)
        let mut by_trip = HashMap::new();
        let mut by_num = HashMap::new();
        let delayed_trip = RailTripLive {
            trip_id: "PLK_IC_1610".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "IC".to_string(),
            numbers: vec!["1610".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 420,
            last_confirmed_seq: Some(1),
            last_station: Some("Wrocław Główny".to_string()),
            stops: vec![crate::models::RailStopUpdate {
                seq: 1,
                stop_id: Some("5100069".to_string()),
                station_name: Some("Wrocław Główny".to_string()),
                arr: None,
                dep: None,
                platform: Some("3".to_string()),
                track: Some("2".to_string()),
                confirmed: true,
                cancelled: false,
            }],
        };
        let ontime_trip = RailTripLive {
            trip_id: "PLK_KD_69102".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "KD".to_string(),
            numbers: vec!["69102".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 30,
            last_confirmed_seq: None,
            last_station: None,
            stops: Vec::new(),
        };
        by_trip.insert(delayed_trip.trip_id.clone(), delayed_trip.clone());
        by_trip.insert(ontime_trip.trip_id.clone(), ontime_trip.clone());
        by_num.insert("1610".to_string(), vec![delayed_trip]);
        by_num.insert("69102".to_string(), vec![ontime_trip]);
        engine.ingest_rail_updates(by_trip, by_num, "2026-06-03T14:00:00Z".to_string(), "dv1".to_string(), "pdp_plk", false, now_ms);
        engine.ingest_rail_disruptions(
            vec![RailDisruption {
                id: "D1".to_string(),
                title: "Utrudnienie".to_string(),
                description: "Opóźnienia w wezle Wroclaw".to_string(),
                severity: "major".to_string(),
                carriers: vec!["IC".to_string()],
                stations: vec!["Wrocław Główny".to_string()],
                started_at_ms: now_ms - 60_000,
            }],
            now_ms,
        );

        let rail_b = engine.export_rail_live_delays(now_ms, 180);
        let rail_b_json = serde_json::to_value(&rail_b).unwrap();
        assert_eq!(rail_b_json["schemaVersion"], 1);
        assert_eq!(rail_b_json["source"], "pdp_plk");
        assert_eq!(rail_b_json["activeTrains"], 2);
        assert!(rail_b_json["trains"].get("IC:1610").is_some());
        assert_eq!(rail_b_json["trains"]["IC:1610"]["lastStation"], "Wrocław Główny");
        assert_eq!(rail_b_json["trains"]["IC:1610"]["platform"], "3");
        assert_eq!(rail_b_json["trains"]["IC:1610"]["track"], "2");
        // Punktualny pociag (30 s < 120 s) nie trafia do mapy trains.
        assert!(rail_b_json["trains"].get("KD:69102").is_none());
        assert_eq!(rail_b_json["disruptions"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn exports_line_directions_with_min_samples_and_cap_of_6() {
        let mut loaded = LoadedProfiles::default();
        loaded.lines.insert(
            ("wroclaw".to_string(), "10".to_string(), "weekday".to_string(), 8),
            HistoricalProfile {
                sample_count: 50,
                mean_delay_sec: 120.0,
                p90_delay_sec: 240.0,
                late_rate: 0.2,
                ema_delay_sec: 120.0,
            },
        );
        // 7 kierunkow z >= 3 probkami + 1 z 2 probkami (powinien zostac pominiety).
        for i in 1..=8 {
            let dkey = format!("kierunek {i}");
            let dname = format!("Kierunek {i}");
            let samples = if i == 8 { 2 } else { i * 5 };
            loaded.line_dir_meta.insert(
                ("wroclaw".to_string(), "10".to_string(), dkey.clone()),
                dname,
            );
            loaded.line_dirs.insert(
                (
                    "wroclaw".to_string(),
                    "10".to_string(),
                    dkey,
                    "weekday".to_string(),
                    8,
                ),
                HistoricalProfile {
                    sample_count: samples,
                    mean_delay_sec: 100.0 + i as f64 * 10.0,
                    p90_delay_sec: 200.0,
                    late_rate: 0.25,
                    ema_delay_sec: 100.0 + i as f64 * 10.0,
                },
            );
        }

        let engine = AnalyticsEngine::new(loaded);
        let export = engine.export_city_delay_profiles("wroclaw", 1_798_600_000_000);
        let line10 = export.lines.get("10").expect("line 10");
        assert_eq!(line10.directions.len(), 6);
        assert!(!line10.directions.contains_key("kierunek 8"));
        assert!(!line10.directions.contains_key("kierunek 1"));
        assert!(line10.directions.contains_key("kierunek 7"));
        assert_eq!(line10.directions["kierunek 7"].name, "Kierunek 7");
    }

    #[test]
    fn weather_multiplier_scales_buffer_and_caps_at_600() {
        assert_eq!(compute_transfer_buffer_with_weather(0, 0, 1.25), 0);
        assert_eq!(compute_transfer_buffer_with_weather(240, 240, 1.0), 240);
        assert_eq!(compute_transfer_buffer_with_weather(240, 240, 1.12), 269);
        assert_eq!(compute_transfer_buffer_with_weather(480, 480, 1.25), 375);
        assert_eq!(compute_transfer_buffer_with_weather(480, 480, 3.0), 600);
    }

    #[test]
    fn calibration_coverage_and_network_summary_work_end_to_end() {
        let engine = AnalyticsEngine::new(LoadedProfiles::default());
        let t0 = "2026-06-03T12:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();

        engine.set_city_weather(
            "wroclaw",
            CityWeatherSnapshot {
                temp_c: 1.5,
                condition: "rain".to_string(),
                precip_mm: 1.2,
                snowfall_cm: 0.0,
                buffer_multiplier: 1.12,
                updated_at_ms: t0,
            },
        );

        let v1 = VehicleSnapshot {
            city: "wroclaw".to_string(),
            vehicle_id: "V1".to_string(),
            line: "D".to_string(),
            mode: "bus".to_string(),
            lat: 51.1000,
            lon: 17.0300,
            bearing: None,
            delay_sec: Some(300),
            timestamp_ms: t0,
            headsign: Some("Os. Sobieskiego".to_string()),
            brigade: None,
            model: None,
            agency: None,
            current_stop: Some("Rondo Reagana".to_string()),
            next_stop: Some("pl. Grunwaldzki".to_string()),
            upcoming_stops: Vec::new(),
            source: "zbiorkom".to_string(),
            is_rail: false,
        };
        let v_no_delay = VehicleSnapshot {
            vehicle_id: "V2".to_string(),
            delay_sec: None,
            ..v1.clone()
        };
        engine.ingest_city_vehicles("wroclaw", vec![v1.clone(), v_no_delay], false, t0);

        // Po 10 min pojazd przesunal sie o ~1.1 km i opoznienie spadlo z 300 s do 150 s (half-life = 10 min).
        let t1 = t0 + 10 * 60_000;
        let v1_moved = VehicleSnapshot {
            lat: 51.1100,
            lon: 17.0300,
            delay_sec: Some(150),
            timestamp_ms: t1,
            ..v1
        };
        engine.ingest_city_vehicles("wroclaw", vec![v1_moved], false, t1);

        // Sprawdzamy, ze profil kierunku trafil do pamieci i batcha.
        assert!(!engine.line_dir_profiles.is_empty());

        let cov = engine.export_coverage(t1);
        assert_eq!(cov.cities.len(), 1);
        assert_eq!(cov.cities[0].city, "wroclaw");
        assert_eq!(cov.cities[0].total_vehicles, 1);
        assert_eq!(cov.cities[0].with_delay_count, 1);
        assert_eq!(cov.cities[0].with_delay_ratio, 1.0);
        let bus_cal = cov.calibration.get("bus").expect("bus calibration");
        assert_eq!(bus_cal.sample_count, 1);
        assert!((bus_cal.avg_ratio_per_10_min - 0.5).abs() < 0.01);
        assert!((bus_cal.estimated_half_life_min.unwrap() - 10.0).abs() < 0.2);

        let live = engine.export_city_live_delays("wroclaw", t1, 180);
        assert_eq!(live.weather.as_ref().unwrap().condition, "rain");

        let summary = engine.export_network_summary(t1, 1234);
        assert_eq!(summary.schema_version, 1);
        assert_eq!(summary.uptime_secs, 1234);
        assert_eq!(summary.active_cities, 1);
        assert_eq!(summary.total_vehicles, 1);
        assert_eq!(summary.cities[0].city, "wroclaw");
        assert_eq!(
            summary.cities[0].weather.as_ref().unwrap().condition,
            "rain"
        );
        assert!(summary.cities[0].top_hubs.len() <= 3);
    }

    #[test]
    fn detects_bottlenecks_by_delay_gain_and_ignores_single_late_terminus() {
        let t0 = 1_795_518_000_000;
        let t1 = t0 + 90_000;
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        // Dwa tramwaje jadace tym samym odcinkiem lapia opoznienie w zatorze.
        let mut v1 = sample_vehicle("wroclaw", "t1", "4", 51.1100, 17.0500, 60, Some("Rondo Reagana"), t0);
        v1.next_stop = Some("pl. Grunwaldzki".to_string());
        v1.upcoming_stops = vec![
            UpcomingStop { name: "Rondo Reagana".to_string(), sched_sec: 12 * 3600 },
            UpcomingStop { name: "pl. Grunwaldzki".to_string(), sched_sec: 12 * 3600 + 120 },
        ];
        let mut v2 = sample_vehicle("wroclaw", "t2", "33", 51.1101, 17.0501, 30, Some("Rondo Reagana"), t0);
        v2.next_stop = Some("pl. Grunwaldzki".to_string());
        v2.upcoming_stops = v1.upcoming_stops.clone();

        // Pojedynczy autobus na koncowce z duzym zastanym opoznieniem nie moze trafic do rankingu.
        let mut lone = sample_vehicle("wroclaw", "b1", "119", 51.0950, 16.9600, 1260, Some("Tyrmanda"), t0);
        lone.mode = "bus".to_string();
        lone.headsign = Some("Tyrmanda".to_string());
        lone.upcoming_stops = vec![UpcomingStop { name: "Tyrmanda".to_string(), sched_sec: 11 * 3600 }];

        engine.ingest_city_vehicles("wroclaw", vec![v1.clone(), v2.clone(), lone.clone()], false, t0);

        let v1_t1 = VehicleSnapshot {
            lat: 51.11005,
            lon: 17.05005,
            delay_sec: Some(210),
            timestamp_ms: t1,
            ..v1
        };
        let v2_t1 = VehicleSnapshot {
            lat: 51.1112,
            lon: 17.0530,
            delay_sec: Some(150),
            timestamp_ms: t1,
            current_stop: Some("pl. Grunwaldzki".to_string()),
            next_stop: Some("Kliniki".to_string()),
            ..v2
        };
        let lone_t1 = VehicleSnapshot {
            delay_sec: Some(1350),
            timestamp_ms: t1,
            ..lone
        };
        engine.ingest_city_vehicles("wroclaw", vec![v1_t1, v2_t1, lone_t1], false, t1);

        let live = engine.export_city_live_delays("wroclaw", t1, 180);
        assert_eq!(live.bottlenecks.len(), 1);
        let bn = &live.bottlenecks[0];
        assert_eq!(bn.label, "Rondo Reagana \u{2192} pl. Grunwaldzki");
        assert_eq!(bn.affected_vehicles, 2);
        assert_eq!(bn.stalled_vehicles, 1);
        assert_eq!(bn.avg_gain_sec, 135);
        assert_eq!(bn.cause, "tram_stall");
        assert_eq!(bn.top_lines.len(), 2);
        assert!(live.hubs.iter().all(|h| h.name != "Tyrmanda"));
    }

    #[test]
    fn prunes_low_signal_in_memory_profiles_and_keeps_valuable_ones() {
        let now_sec: i64 = 1_795_600_000;
        let now_ms = now_sec * 1000;
        let engine = AnalyticsEngine::new(LoadedProfiles::default());

        let mk = |sample_count: u64, updated_at: i64| TrackedProfile {
            profile: HistoricalProfile {
                sample_count,
                mean_delay_sec: 120.0,
                p90_delay_sec: 200.0,
                late_rate: 0.25,
                ema_delay_sec: 120.0,
            },
            updated_at,
        };

        // Szumowe wpisy do usuniecia.
        engine
            .hub_profiles
            .insert(("wroclaw".into(), "old1".into(), "weekday".into(), 8), mk(1, now_sec - 25 * 3600));
        engine
            .cell_profiles
            .insert(("wroclaw".into(), 100, 200, "weekday".into(), 8), mk(2, now_sec - 73 * 3600));
        engine.line_dir_profiles.insert(
            ("wroclaw".into(), "4".into(), "dir_old".into(), "weekday".into(), 8),
            mk(1, 0),
        );

        // Wpisy, ktore musza zostac w pamieci.
        engine
            .hub_profiles
            .insert(("wroclaw".into(), "fresh1".into(), "weekday".into(), 8), mk(1, now_sec - 3600));
        engine
            .hub_profiles
            .insert(("wroclaw".into(), "keep5".into(), "weekday".into(), 8), mk(5, now_sec - 10 * 24 * 3600));
        engine
            .cell_profiles
            .insert(("wroclaw".into(), 101, 201, "weekday".into(), 8), mk(2, now_sec - 48 * 3600));
        engine.line_dir_profiles.insert(
            ("wroclaw".into(), "4".into(), "dir_keep".into(), "weekday".into(), 8),
            mk(6, now_sec - 10 * 24 * 3600),
        );

        // Przeterminowane i swieze bufory pomocnicze.
        engine.prev_moving_delay.insert(
            ("wroclaw".into(), "v_old".into()),
            PrevMovingDelay { lat: 51.1, lon: 17.0, delay_sec: 100, ts_ms: now_ms - 3 * 3600 * 1000 },
        );
        engine.prev_moving_delay.insert(
            ("wroclaw".into(), "v_new".into()),
            PrevMovingDelay { lat: 51.1, lon: 17.0, delay_sec: 100, ts_ms: now_ms - 1800 * 1000 },
        );
        engine.boosted_cities.insert("old_city".into(), now_ms - 2 * 3600 * 1000);
        engine.boosted_cities.insert("new_city".into(), now_ms - 1800 * 1000);

        let removed = engine.prune_low_signal_in_memory_profiles(now_sec);
        assert_eq!(removed, 5);

        assert!(!engine.hub_profiles.contains_key(&("wroclaw".into(), "old1".into(), "weekday".into(), 8)));
        assert!(engine.hub_profiles.contains_key(&("wroclaw".into(), "fresh1".into(), "weekday".into(), 8)));
        assert!(engine.hub_profiles.contains_key(&("wroclaw".into(), "keep5".into(), "weekday".into(), 8)));
        assert!(!engine.cell_profiles.contains_key(&("wroclaw".into(), 100, 200, "weekday".into(), 8)));
        assert!(engine.cell_profiles.contains_key(&("wroclaw".into(), 101, 201, "weekday".into(), 8)));
        assert!(!engine.line_dir_profiles.contains_key(&("wroclaw".into(), "4".into(), "dir_old".into(), "weekday".into(), 8)));
        assert!(engine.line_dir_profiles.contains_key(&("wroclaw".into(), "4".into(), "dir_keep".into(), "weekday".into(), 8)));
        assert_eq!(engine.prev_moving_delay.len(), 1);
        assert_eq!(engine.boosted_cities.len(), 1);
    }
}
