use reqwest::Client;
use serde::Deserialize;

use crate::cities::CityConfig;
use crate::models::{Bbox, CityWeatherSnapshot};

const OPEN_METEO_URL: &str = "https://api.open-meteo.com/v1/forecast";

#[derive(Debug, Deserialize)]
struct OpenMeteoCurrent {
    temperature_2m: Option<f64>,
    precipitation: Option<f64>,
    snowfall: Option<f64>,
    weather_code: Option<i32>,
}

#[derive(Debug, Deserialize)]
struct OpenMeteoItem {
    current: Option<OpenMeteoCurrent>,
}

/// Wylicza srodek miasta z `zbiorkom_bbox` (z fallbackiem do `center`).
pub fn city_weather_center(city: &CityConfig) -> (f64, f64) {
    if let Some(bbox) = Bbox::parse(&city.zbiorkom_bbox) {
        return (
            ((bbox.min_lat + bbox.max_lat) * 0.5 * 10_000.0).round() / 10_000.0,
            ((bbox.min_lon + bbox.max_lon) * 0.5 * 10_000.0).round() / 10_000.0,
        );
    }
    (city.center.lat, city.center.lon)
}

/// Klasyfikuje warunki pogodowe oraz mnoznik bufora przesiadki.
pub fn classify_weather(
    temp_c: f64,
    precip_mm: f64,
    snowfall_cm: f64,
    weather_code: i32,
) -> (&'static str, f64) {
    if temp_c <= 0.5
        && (precip_mm >= 0.1
            || snowfall_cm >= 0.1
            || matches!(weather_code, 56 | 57 | 66 | 67 | 71..=77 | 85 | 86))
    {
        ("freezing", 1.25)
    } else if snowfall_cm >= 0.1 || matches!(weather_code, 71..=77 | 85 | 86) {
        ("snow", 1.25)
    } else if precip_mm >= 0.3 || matches!(weather_code, 51..=65 | 80..=82 | 95..=99) {
        ("rain", 1.12)
    } else {
        ("dry", 1.0)
    }
}

/// Pobiera biezaca pogode dla listy miast jednym zbiorczym zapytaniem Open-Meteo (bez klucza API).
pub async fn fetch_cities_weather(
    client: &Client,
    cities: &[CityConfig],
    now_ms: i64,
) -> Result<Vec<(String, CityWeatherSnapshot)>, String> {
    if cities.is_empty() {
        return Ok(Vec::new());
    }

    let mut lats = Vec::with_capacity(cities.len());
    let mut lons = Vec::with_capacity(cities.len());
    for city in cities {
        let (lat, lon) = city_weather_center(city);
        lats.push(format!("{lat:.4}"));
        lons.push(format!("{lon:.4}"));
    }

    let url = format!(
        "{OPEN_METEO_URL}?latitude={}&longitude={}&current=temperature_2m,precipitation,snowfall,weather_code",
        lats.join(","),
        lons.join(",")
    );

    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("open_meteo: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("open_meteo HTTP {}", resp.status()));
    }

    let raw: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("open_meteo JSON: {e}"))?;

    // Dla jednego miasta Open-Meteo zwraca obiekt, dla wielu tablice obiektow.
    let items: Vec<OpenMeteoItem> = if raw.is_array() {
        serde_json::from_value(raw).map_err(|e| format!("open_meteo array: {e}"))?
    } else {
        vec![serde_json::from_value(raw).map_err(|e| format!("open_meteo object: {e}"))?]
    };

    let mut out = Vec::with_capacity(cities.len().min(items.len()));
    for (city, item) in cities.iter().zip(items.into_iter()) {
        let Some(cur) = item.current else {
            continue;
        };
        let temp_c = (cur.temperature_2m.unwrap_or(0.0) * 10.0).round() / 10.0;
        let precip_mm = (cur.precipitation.unwrap_or(0.0).max(0.0) * 10.0).round() / 10.0;
        let snowfall_cm = (cur.snowfall.unwrap_or(0.0).max(0.0) * 10.0).round() / 10.0;
        let code = cur.weather_code.unwrap_or(0);
        let (condition, buffer_multiplier) = classify_weather(temp_c, precip_mm, snowfall_cm, code);

        out.push((
            city.id.clone(),
            CityWeatherSnapshot {
                temp_c,
                condition: condition.to_string(),
                precip_mm,
                snowfall_cm,
                buffer_multiplier,
                updated_at_ms: now_ms,
            },
        ));
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cities::{CityBounds, CityCenter};

    #[test]
    fn classifies_weather_conditions_and_multipliers() {
        assert_eq!(classify_weather(12.0, 0.0, 0.0, 0), ("dry", 1.0));
        assert_eq!(classify_weather(8.0, 0.5, 0.0, 0), ("rain", 1.12));
        assert_eq!(classify_weather(7.0, 0.0, 0.0, 61), ("rain", 1.12));
        assert_eq!(classify_weather(6.0, 0.0, 0.0, 95), ("rain", 1.12));
        assert_eq!(classify_weather(1.2, 0.0, 0.3, 0), ("snow", 1.25));
        assert_eq!(classify_weather(2.0, 0.0, 0.0, 73), ("snow", 1.25));
        assert_eq!(classify_weather(-1.0, 0.2, 0.0, 0), ("freezing", 1.25));
        assert_eq!(classify_weather(0.5, 0.0, 0.0, 66), ("freezing", 1.25));
        assert_eq!(classify_weather(-3.0, 0.0, 0.0, 0), ("dry", 1.0));
    }

    #[test]
    fn computes_center_from_zbiorkom_bbox() {
        let city = CityConfig {
            id: "wroclaw".to_string(),
            name: "Wrocław".to_string(),
            center: CityCenter {
                lat: 51.1079,
                lon: 17.0385,
            },
            bounds: CityBounds {
                min_lat: 50.95,
                max_lat: 51.25,
                min_lon: 16.7,
                max_lon: 17.25,
            },
            zbiorkom_slug: "wroclaw".to_string(),
            zbiorkom_bbox: "16.7,50.95,17.25,51.25".to_string(),
            zbiorkom_agencies: None,
            kp_prefix: None,
            rail_agencies: Vec::new(),
            live: true,
            direct_bus_position: false,
            tier: 1,
        };
        let (lat, lon) = city_weather_center(&city);
        assert!((lat - 51.1).abs() < 0.001);
        assert!((lon - 16.975).abs() < 0.001);
    }
}
