use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpcomingStop {
    pub name: String,
    /// Sekunda doby lokalnej (Europe/Warsaw) rozkladowego odjazdu lub przyjazdu.
    pub sched_sec: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VehicleSnapshot {
    pub city: String,
    pub vehicle_id: String,
    pub line: String,
    /// Typ: "tram", "bus", "train", "trolleybus", "subway".
    pub mode: String,
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearing: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_sec: Option<i32>,
    /// Epoch ms pomiaru GPS lub odebrania.
    pub timestamp_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headsign: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brigade: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agency: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_stop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_stop: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub upcoming_stops: Vec<UpcomingStop>,
    /// Zrodlo: "zbiorkom", "zbiorkom_rail", "kp", "mpk_wroclaw".
    pub source: String,
    pub is_rail: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RailStopUpdate {
    pub seq: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub station_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arr: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dep: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<String>,
    pub confirmed: bool,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RailTripLive {
    #[serde(rename = "tripId")]
    pub trip_id: String,
    #[serde(rename = "startDate", skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    pub agency: String,
    pub numbers: Vec<String>,
    pub cancelled: bool,
    pub detour: bool,
    #[serde(rename = "delaySec")]
    pub delay_sec: i32,
    #[serde(rename = "lastConfirmedSeq", skip_serializing_if = "Option::is_none")]
    pub last_confirmed_seq: Option<i32>,
    #[serde(rename = "lastStation", default, skip_serializing_if = "Option::is_none")]
    pub last_station: Option<String>,
    pub stops: Vec<RailStopUpdate>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Bbox {
    pub min_lon: f64,
    pub min_lat: f64,
    pub max_lon: f64,
    pub max_lat: f64,
}

impl Bbox {
    pub fn parse(raw: &str) -> Option<Self> {
        let parts: Vec<f64> = raw
            .split(',')
            .map(|p| p.trim().parse::<f64>())
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        if parts.len() != 4 || !parts.iter().all(|v| v.is_finite()) {
            return None;
        }
        let (min_lon, min_lat, max_lon, max_lat) = (parts[0], parts[1], parts[2], parts[3]);
        if min_lon > max_lon || min_lat > max_lat {
            return None;
        }
        if min_lat < -90.0 || max_lat > 90.0 || min_lon < -180.0 || max_lon > 180.0 {
            return None;
        }
        Some(Self {
            min_lon,
            min_lat,
            max_lon,
            max_lat,
        })
    }

    pub fn contains(&self, lat: f64, lon: f64) -> bool {
        lat >= self.min_lat && lat <= self.max_lat && lon >= self.min_lon && lon <= self.max_lon
    }

    /// Poszerza obszar o margines ułamkowy (np. 0.2 = 20% na kazda strone),
    /// aby szybkie przesuniecie mapy nie odsłaniało pustych krawedzi.
    pub fn expanded(&self, ratio: f64) -> Self {
        let dlat = (self.max_lat - self.min_lat).abs() * ratio;
        let dlon = (self.max_lon - self.min_lon).abs() * ratio;
        Self {
            min_lon: (self.min_lon - dlon).max(-180.0),
            min_lat: (self.min_lat - dlat).max(-90.0),
            max_lon: (self.max_lon + dlon).min(180.0),
            max_lat: (self.max_lat + dlat).min(90.0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VehiclesResponse {
    pub city: String,
    pub updated_at: i64,
    pub count: usize,
    pub total_in_city: usize,
    pub boosted: bool,
    pub vehicles: Vec<VehicleSnapshot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rail_vehicles: Vec<VehicleSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapZone {
    pub id: String,
    pub lat: f64,
    pub lon: f64,
    pub radius_m: u32,
    pub avg_delay_sec: i32,
    pub max_delay_sec: i32,
    pub p90_delay_sec: i32,
    /// Skala 0.0..1.0 dla warstwy heatmap MapLibre.
    pub intensity: f32,
    /// "moderate", "heavy", "severe".
    pub severity: String,
    pub vehicle_count: u32,
    pub delayed_count: u32,
    pub top_lines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubDelaySummary {
    pub id: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub max_delay_sec: i32,
    pub vehicle_count: u32,
    pub delayed_count: u32,
    /// "normal", "moderate", "heavy", "severe".
    pub severity: String,
    pub top_lines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_vs_typical_sec: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapCitySummary {
    pub active_vehicles: u32,
    pub delayed_vehicles: u32,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hottest_hub: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapResponse {
    pub city: String,
    pub updated_at: i64,
    pub zones: Vec<HeatmapZone>,
    pub hubs: Vec<HubDelaySummary>,
    pub summary: HeatmapCitySummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LineDelaySummary {
    pub line: String,
    pub mode: String,
    pub active_vehicles: u32,
    pub avg_delay_sec: i32,
    pub median_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub delayed_ratio: f32,
    /// "rising", "falling", "stable".
    pub trend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    /// Estymowane opozn. dla pojazdow tej linii bez nadajnika GPS.
    pub estimated_untracked_delay_sec: i32,
    pub estimate_confidence: f32,
    /// Sugerowany bufor przesiadki [s] wyliczony z rozrzutu (p90).
    pub recommended_transfer_buffer_sec: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinesDelayResponse {
    pub city: String,
    pub updated_at: i64,
    pub day_type: String,
    pub hour_bucket: u8,
    pub lines: Vec<LineDelaySummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubsDelayResponse {
    pub city: String,
    pub updated_at: i64,
    pub hubs: Vec<HubDelaySummary>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DelayEstimateLegInput {
    pub id: String,
    pub mode: String,
    #[serde(default)]
    pub line: Option<String>,
    #[serde(default)]
    pub trip_id: Option<String>,
    #[serde(default)]
    pub train_number: Option<String>,
    #[serde(default)]
    pub direction: Option<String>,
    #[serde(default)]
    pub from_stop: Option<String>,
    #[serde(default)]
    pub to_stop: Option<String>,
    #[serde(default)]
    pub from_lat: Option<f64>,
    #[serde(default)]
    pub from_lon: Option<f64>,
    #[serde(default)]
    pub to_lat: Option<f64>,
    #[serde(default)]
    pub to_lon: Option<f64>,
    #[serde(default)]
    pub scheduled_departure_sec: Option<i32>,
    #[serde(default)]
    pub scheduled_arrival_sec: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DelayEstimateRequest {
    pub city: String,
    #[serde(default)]
    pub date: Option<String>,
    pub legs: Vec<DelayEstimateLegInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchedVehicleInfo {
    pub vehicle_id: String,
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearing: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_stop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_stop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelayEstimateLegOutput {
    pub id: String,
    /// "live", "estimated", "scheduled".
    pub status: String,
    pub delay_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrival_delay_sec: Option<i32>,
    pub confidence: f32,
    /// "live_gps", "live_plk", "live_line_peers", "live_corridor", "historical_profile", "blended", "none".
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_avg_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_avg_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    pub recommended_transfer_buffer_sec: i32,
    pub cancelled: bool,
    pub detour: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vehicle: Option<MatchedVehicleInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelayEstimateResponse {
    pub city: String,
    pub updated_at: i64,
    pub legs: Vec<DelayEstimateLegOutput>,
}

/// Automatycznie wykryty zator komunikacyjny na podstawie strumienia GPS (bez AI).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrafficAnomaly {
    pub id: String,
    pub city: String,
    /// "tram_stall", "bus_congestion", "hub_anomaly".
    pub kind: String,
    /// "minor", "major", "blocking".
    pub severity: String,
    /// "tram", "bus", "mixed".
    pub mode: String,
    pub location_name: String,
    pub lat: f64,
    pub lon: f64,
    pub lines: Vec<String>,
    pub stalled_vehicles: u32,
    pub affected_vehicles: u32,
    pub avg_delay_sec: i32,
    pub max_delay_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_vs_normal_sec: Option<i32>,
    pub detected_at_ms: i64,
    pub updated_at_ms: i64,
    pub duration_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnomaliesResponse {
    pub city: String,
    pub updated_at: i64,
    pub anomalies: Vec<TrafficAnomaly>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RouteInsightsRequest {
    pub city: String,
    #[serde(default)]
    pub date: Option<String>,
    /// Sekunda doby planowego wyjazdu (Europe/Warsaw).
    pub departure_sec: i32,
    pub legs: Vec<DelayEstimateLegInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HourlyDelayPoint {
    pub hour: u8,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub sample_count: u64,
    pub is_departure_hour: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteHotspotInsight {
    pub name: String,
    pub avg_delay_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_vs_typical_sec: Option<i32>,
    pub delayed_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferRiskInsight {
    pub stop_name: String,
    pub from_line: String,
    pub to_line: String,
    pub margin_sec: i32,
    pub feeder_p90_delay_sec: i32,
    /// "tight", "risky".
    pub risk: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteInsightsResponse {
    pub city: String,
    pub updated_at: i64,
    /// True wylacznie gdy backend ma wystarczajaco danych historycznych lub live dla tej trasy.
    pub ready: bool,
    /// "low", "moderate", "high".
    pub risk_level: String,
    pub day_type: String,
    pub focus_hour: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus_mode: Option<String>,
    pub expected_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub late_probability: f32,
    pub sample_count: u64,
    pub hourly_profile: Vec<HourlyDelayPoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hotspot: Option<RouteHotspotInsight>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub transfer_risks: Vec<TransferRiskInsight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_anomaly: Option<TrafficAnomaly>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceHealthSummary {
    pub source: String,
    pub attempts: u64,
    pub failures: u64,
    pub consecutive_failures: u32,
    pub circuit_open: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_success_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct R2StatusSummary {
    pub enabled: bool,
    pub bucket: String,
    pub target_cities: usize,
    pub uploads_ok: u64,
    pub uploads_failed: u64,
    pub uploads_skipped: u64,
    pub consecutive_errors: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ok_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_live_publish_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_profile_publish_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_backup_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemStatus {
    pub service: String,
    pub version: String,
    pub uptime_secs: u64,
    pub cities_configured: usize,
    pub cities_live_active: usize,
    pub total_vehicles_in_memory: usize,
    pub total_rail_trips_cached: usize,
    pub boosted_cities: Vec<String>,
    pub db_size_bytes: u64,
    pub historical_line_profiles: usize,
    pub historical_hub_profiles: usize,
    pub sources: Vec<SourceHealthSummary>,
    pub r2: R2StatusSummary,
}

/// Aktywne utrudnienie kolejowe (z oficjalnego API PDP PKP PLK).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailDisruption {
    pub id: String,
    pub title: String,
    pub description: String,
    /// "minor", "major", "blocking".
    pub severity: String,
    pub carriers: Vec<String>,
    pub stations: Vec<String>,
    pub started_at_ms: i64,
}

/// Eksport Warstwy A dla pojedynczego kierunku linii miejskiej.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLineDirectionProfileExport {
    pub name: String,
    /// dayType -> hour -> [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct]
    pub buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32, u8)>>,
}

/// Eksport Warstwy A dla linii miejskiej (deterministyczny JSON pod R2).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLineProfileExport {
    pub mode: String,
    /// dayType -> hour -> [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct]
    pub buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32, u8)>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub directions: BTreeMap<String, CityLineDirectionProfileExport>,
}

/// Eksport Warstwy A dla wezla miejskiego.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityHubProfileExport {
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    /// dayType -> hour -> [sampleCount, shrunkDelaySec, p90DelaySec]
    pub buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32)>>,
}

/// Eksport Warstwy A dla miasta: `{city}/delay-profiles.json.gz`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityDelayProfilesExport {
    pub schema_version: u32,
    pub city: String,
    pub generated_at: String,
    pub generated_at_ms: i64,
    pub min_samples: u64,
    pub lines: BTreeMap<String, CityLineProfileExport>,
    pub hubs: BTreeMap<String, CityHubProfileExport>,
}

/// Eksport Warstwy A dla zbiorczego przewoznika kolejowego.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailCarrierProfileExport {
    /// dayType -> hour -> [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct, cancelRatePct]
    pub buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32, u8, u8)>>,
}

/// Eksport Warstwy A dla pojedynczego pociagu.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailTrainProfileExport {
    pub agency: String,
    pub train_key: String,
    /// dayType -> hour -> [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct, cancelRatePct]
    pub buckets: BTreeMap<String, BTreeMap<String, (u64, i32, i32, u8, u8)>>,
}

/// Eksport Warstwy A dla kolei: `polska/rail-delay-profiles.json.gz`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailDelayProfilesExport {
    pub schema_version: u32,
    pub generated_at: String,
    pub generated_at_ms: i64,
    pub min_samples: u64,
    pub carriers: BTreeMap<String, RailCarrierProfileExport>,
    pub trains: BTreeMap<String, RailTrainProfileExport>,
}

/// Eksport Warstwy B linii miejskiej (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLiveLineExport {
    pub line: String,
    pub mode: String,
    pub active_vehicles: u32,
    pub avg_delay_sec: i32,
    pub median_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub delayed_ratio: f32,
    pub trend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    pub estimated_untracked_delay_sec: i32,
    pub estimate_confidence: f32,
    pub recommended_transfer_buffer_sec: i32,
}

/// Eksport Warstwy B wezla miejskiego (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLiveHubExport {
    pub id: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub max_delay_sec: i32,
    pub vehicle_count: u32,
    pub delayed_count: u32,
    pub severity: String,
    pub top_lines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_vs_typical_sec: Option<i32>,
}

/// Eksport Warstwy B anomalii ruchowej (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLiveAnomalyExport {
    pub id: String,
    pub city: String,
    pub kind: String,
    pub severity: String,
    pub mode: String,
    pub location_name: String,
    pub lat: f64,
    pub lon: f64,
    pub lines: Vec<String>,
    pub stalled_vehicles: u32,
    pub affected_vehicles: u32,
    pub avg_delay_sec: i32,
    pub max_delay_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_vs_normal_sec: Option<i32>,
    pub detected_at_ms: i64,
    pub updated_at_ms: i64,
    pub duration_sec: u64,
}

/// Migawka pogody dla miasta z Open-Meteo (modyfikator bufora przesiadek).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityWeatherSnapshot {
    pub temp_c: f64,
    /// "dry", "rain", "snow", "freezing".
    pub condition: String,
    pub precip_mm: f64,
    pub snowfall_cm: f64,
    pub buffer_multiplier: f64,
    pub updated_at_ms: i64,
}

/// Skrocona pogoda dolaczana do publicznego network-summary.json.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSummaryWeather {
    pub temp_c: f64,
    pub condition: String,
    pub buffer_multiplier: f64,
}

/// Linia tracaca czas na danym waskim gardle (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLiveBottleneckLineExport {
    pub line: String,
    pub mode: String,
    pub avg_gain_sec: i32,
}

/// Odcinek, ulica lub wezel, w ktorym pojazdy realnie lapia opoznienie (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLiveBottleneckExport {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_stop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_stop: Option<String>,
    pub lat: f64,
    pub lon: f64,
    pub avg_gain_sec: i32,
    pub avg_delay_sec: i32,
    pub affected_vehicles: u32,
    pub stalled_vehicles: u32,
    /// "tram", "bus" lub "mixed".
    pub mode: String,
    /// "tram_stall", "bus_congestion", "mixed_congestion" lub "slow_segment".
    pub cause: String,
    pub top_lines: Vec<CityLiveBottleneckLineExport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_vs_typical_sec: Option<i32>,
}

/// Referencja przystanku w zweryfikowanym objezdzie (do uziemienia w lokalnym GTFS na telefonie).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetourStopRefExport {
    pub stop_id: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
}

/// Przystanek na zweryfikowanej trasie objazdowej wraz z czasem wzgledem `fromStop`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetourStopExport {
    pub stop_id: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub offset_sec: i32,
    pub is_temporary: bool,
}

/// Okno godzinowe obowiazywania zmiany w ciagu doby ("HH:MM").
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetourHoursExport {
    pub from: String,
    pub to: String,
}

fn default_detour_source() -> String {
    "disruption".to_string()
}

fn default_detour_confidence() -> f32 {
    1.0
}

/// Objazd lub skrocenie linii zweryfikowane na RPi przez >= 3 niezalezne przejazdy GPS.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedDetourExport {
    pub id: String,
    pub alert_id: String,
    pub headline: String,
    pub line: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    pub change: String,
    #[serde(default = "default_detour_source")]
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_stop: Option<DetourStopRefExport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_stop: Option<DetourStopRefExport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stops: Vec<DetourStopExport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub omitted_stops: Vec<DetourStopRefExport>,
    pub normal_duration_sec: i32,
    pub detour_duration_sec: i32,
    pub delta_sec: i32,
    pub confirmations: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mae_sec: Option<i32>,
    #[serde(default = "default_detour_confidence")]
    pub confidence: f32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub geometry: Vec<[f64; 2]>,
    pub verified_at_ms: i64,
    pub last_confirmed_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_from_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_until_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hours: Vec<DetourHoursExport>,
}

/// Linia zastepcza (np. 701 "Za tramwaj") spoza GTFS, zweryfikowana przez >= 3 przejazdy GPS.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedTemporaryLineExport {
    pub id: String,
    pub alert_id: String,
    pub headline: String,
    pub line: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    pub stops: Vec<DetourStopExport>,
    pub headway_sec: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_observed_departure_sec: Option<i32>,
    pub confirmations: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub geometry: Vec<[f64; 2]>,
    pub verified_at_ms: i64,
    pub last_confirmed_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_from_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_until_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hours: Vec<DetourHoursExport>,
}

/// Realny profil czasu przejazdu miedzy para sasiednich przystankow (stop_a -> stop_b).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorridorSegmentProfileExport {
    pub from_stop_id: String,
    pub from_stop_name: String,
    pub to_stop_id: String,
    pub to_stop_name: String,
    pub mode: String,
    pub scheduled_sec: i32,
    pub mean_actual_sec: i32,
    pub p90_actual_sec: i32,
    pub delay_gain_sec: i32,
    pub sample_count: u32,
}

/// Krotkoterminowa prognoza rozchodzenia sie opoznien w korytarzu (+15 / +30 min).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelayForecastEntryExport {
    pub hub_id: String,
    pub hub_name: String,
    pub lat: f64,
    pub lon: f64,
    pub current_delay_sec: i32,
    pub predicted_15m_sec: i32,
    pub predicted_30m_sec: i32,
    pub confidence: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_hub_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub affected_lines: Vec<String>,
}

/// Eksport prognoz korytarzowych i wolnych odcinkow miasta (`GET /v1/corridors`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityCorridorForecastExport {
    pub schema_version: u32,
    pub city: String,
    pub updated_at_ms: i64,
    pub day_type: String,
    pub hour: u8,
    pub forecasts: Vec<DelayForecastEntryExport>,
    pub slowest_segments: Vec<CorridorSegmentProfileExport>,
}

/// Stacja kolejowa z mierzalnym przyrostem opoznienia lub dlugim postojem (PKP PLK).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailStationHotspotExport {
    pub agency: String,
    pub station_name: String,
    pub day_type: String,
    pub hour: u8,
    pub sample_count: u32,
    pub mean_delay_gain_sec: i32,
    pub p90_delay_gain_sec: i32,
    pub mean_dwell_sec: i32,
}

/// Eksport hotspotow stacji kolejowych (`GET /v1/rail/hotspots`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailHotspotsExport {
    pub schema_version: u32,
    pub updated_at_ms: i64,
    pub hotspots: Vec<RailStationHotspotExport>,
}

/// Linia aktywna w GTFS bez zadnych pojazdow GPS mimo dzialajacego zrodla miasta.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhostLineIssue {
    pub city: String,
    pub line: String,
    pub mode: String,
    pub active_city_vehicles: u32,
    pub minutes_missing: u32,
}

/// Linia ze stalym, systematycznym przesunieciem czasu wzgledem rozkladu GTFS.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleShiftIssue {
    pub city: String,
    pub line: String,
    pub mode: String,
    pub median_delay_sec: i32,
    pub sample_vehicles: u32,
    pub minutes_persistent: u32,
}

/// Wynik canary swiezosci manifest.json miasta na data.kilometr.app.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFreshnessEntry {
    pub city: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub age_hours: Option<f64>,
    pub last_checked_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Zasoby serwera Raspberry Pi (RAM, dysk, uptime).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiResourceSummary {
    pub rss_mb: u64,
    pub disk_free_gb: f64,
    pub disk_total_gb: f64,
    pub uptime_secs: u64,
}

/// Pelny raport jakosci danych GTFS vs GPS i canary (`GET /v1/quality`, `telemetry/quality-report.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QualityReportExport {
    pub schema_version: u32,
    pub generated_at_ms: i64,
    pub ghost_lines: Vec<GhostLineIssue>,
    pub schedule_shifts: Vec<ScheduleShiftIssue>,
    pub manifest_freshness: Vec<ManifestFreshnessEntry>,
    pub degraded_sources: Vec<String>,
    pub pi_resources: PiResourceSummary,
}

/// Eksport Warstwy B dla miasta: `{city}/live-delays.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityLiveDelaysExport {
    pub schema_version: u32,
    pub city: String,
    pub updated_at_ms: i64,
    pub ttl_sec: u64,
    pub day_type: String,
    pub hour: u8,
    pub active_vehicles: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weather: Option<CityWeatherSnapshot>,
    pub lines: Vec<CityLiveLineExport>,
    pub hubs: Vec<CityLiveHubExport>,
    pub anomalies: Vec<CityLiveAnomalyExport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bottlenecks: Vec<CityLiveBottleneckExport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub verified_detours: Vec<VerifiedDetourExport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub verified_temporary_lines: Vec<VerifiedTemporaryLineExport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub corridor_forecasts: Vec<DelayForecastEntryExport>,
}

/// Eksport Warstwy B: statystyki przewoznika kolejowego (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailLiveCarrierSummary {
    pub agency: String,
    pub active_trains: u32,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub delayed_ratio: f32,
    pub cancelled_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
}

/// Eksport Warstwy B: opozniony, odwolany lub objazdowy pociag (camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailLiveTrainEntry {
    pub agency: String,
    pub number: String,
    pub delay_sec: i32,
    pub cancelled: bool,
    pub detour: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_station: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typical_delay_sec: Option<i32>,
}

/// Eksport Warstwy B dla kolei: `polska/rail-live-delays.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailLiveDelaysExport {
    pub schema_version: u32,
    pub updated_at_ms: i64,
    pub ttl_sec: u64,
    pub day_type: String,
    pub hour: u8,
    pub source: String,
    pub active_trains: u32,
    pub carriers: Vec<RailLiveCarrierSummary>,
    pub trains: BTreeMap<String, RailLiveTrainEntry>,
    pub disruptions: Vec<RailDisruption>,
}

/// Pokrycie pola opoznienia GPS dla pojedynczego miasta.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CityDelayCoverage {
    pub city: String,
    pub total_vehicles: u32,
    pub with_delay_count: u32,
    pub with_delay_ratio: f32,
}

/// Kalibracja wygasania opoznien (half-life) dla danego srodka transportu.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeCalibrationExport {
    pub sample_count: u64,
    pub avg_ratio_per_10_min: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_half_life_min: Option<f64>,
}

/// Eksport pokrycia GPS i kalibracji: `telemetry/coverage.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageExport {
    pub schema_version: u32,
    pub updated_at_ms: i64,
    pub cities: Vec<CityDelayCoverage>,
    pub calibration: BTreeMap<String, ModeCalibrationExport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSummaryCarrier {
    pub agency: String,
    pub active_trains: u32,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub delayed_ratio: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSummaryHub {
    pub name: String,
    pub avg_delay_sec: i32,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSummaryCity {
    pub city: String,
    pub active_vehicles: u32,
    pub with_delay_ratio: f32,
    pub avg_delay_sec: i32,
    pub p90_delay_sec: i32,
    pub delayed_ratio: f32,
    pub anomalies_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weather: Option<NetworkSummaryWeather>,
    pub top_hubs: Vec<NetworkSummaryHub>,
}

/// Publiczne zbiorcze podsumowanie sieci: `telemetry/network-summary.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSummaryExport {
    pub schema_version: u32,
    pub updated_at_ms: i64,
    pub uptime_secs: u64,
    pub total_vehicles: u32,
    pub total_trains: u32,
    pub active_cities: u32,
    pub total_anomalies: u32,
    pub rail_source: String,
    pub rail_carriers: Vec<NetworkSummaryCarrier>,
    pub cities: Vec<NetworkSummaryCity>,
}
