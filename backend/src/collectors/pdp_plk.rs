use reqwest::{Client, StatusCode};
use serde_json::Value;
use std::collections::HashMap;
use tracing::debug;

use crate::models::{RailDisruption, RailStopUpdate, RailTripLive};

pub enum PdpOperationsOutcome {
    NotModified,
    Updated {
        by_trip_id: HashMap<String, RailTripLive>,
        by_number: HashMap<String, Vec<RailTripLive>>,
        data_version: Option<String>,
        is_incremental: bool,
        timestamp_iso: String,
    },
}

/// Weryfikuje klucz API PDP przez lekki endpoint `/api/v1/data-version`.
pub async fn check_pdp_api(
    client: &Client,
    base_url: &str,
    api_key: &str,
) -> Result<String, String> {
    let url = format!("{}/api/v1/data-version", base_url.trim_end_matches('/'));
    let resp = client
        .get(&url)
        .header("X-API-Key", api_key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("pdp data-version sieciowy blad: {e}"))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("pdp data-version HTTP {}: {}", status, truncate(&body, 160)));
    }
    Ok(body.trim().to_string())
}

/// Pobiera biezace operacje kolejowe z oficjalnego API PKP PLK (PDP).
/// Gdy podano `since_version` i serwer odrzuci delte (4xx), automatycznie ponawia pelne pobranie.
pub async fn fetch_pdp_operations(
    client: &Client,
    base_url: &str,
    api_key: &str,
    since_version: Option<&str>,
) -> Result<PdpOperationsOutcome, String> {
    let base = base_url.trim_end_matches('/');
    let since_clean = since_version.map(str::trim).filter(|s| !s.is_empty());

    if let Some(dv) = since_clean {
        let delta_url = format!("{base}/api/v1/operations?since={}", urlencoding::encode(dv));
        match send_pdp_get(client, &delta_url, api_key).await {
            Ok(None) => return Ok(PdpOperationsOutcome::NotModified),
            Ok(Some(val)) => {
                let outcome = parse_pdp_operations(&val, true, Some(dv));
                return Ok(outcome);
            }
            Err(PdpHttpError::Auth(msg)) => return Err(msg),
            Err(PdpHttpError::ClientStatus(code, msg)) => {
                debug!(
                    "PDP delta since={dv} odrzucona (HTTP {code}: {msg}), ponawiam pelne pobranie"
                );
            }
            Err(PdpHttpError::Other(msg)) => {
                debug!("PDP delta since={dv} blad ({msg}), ponawiam pelne pobranie");
            }
        }
    }

    let full_url = format!("{base}/api/v1/operations");
    match send_pdp_get(client, &full_url, api_key).await {
        Ok(None) => Ok(PdpOperationsOutcome::NotModified),
        Ok(Some(val)) => Ok(parse_pdp_operations(&val, false, None)),
        Err(PdpHttpError::Auth(msg))
        | Err(PdpHttpError::ClientStatus(_, msg))
        | Err(PdpHttpError::Other(msg)) => Err(msg),
    }
}

/// Pobiera aktywne utrudnienia kolejowe z `/api/v1/disruptions`.
pub async fn fetch_pdp_disruptions(
    client: &Client,
    base_url: &str,
    api_key: &str,
    now_ms: i64,
) -> Result<Vec<RailDisruption>, String> {
    let url = format!("{}/api/v1/disruptions", base_url.trim_end_matches('/'));
    match send_pdp_get(client, &url, api_key).await {
        Ok(None) => Ok(Vec::new()),
        Ok(Some(val)) => Ok(parse_pdp_disruptions(&val, now_ms)),
        Err(PdpHttpError::Auth(msg))
        | Err(PdpHttpError::ClientStatus(_, msg))
        | Err(PdpHttpError::Other(msg)) => Err(msg),
    }
}

enum PdpHttpError {
    Auth(String),
    ClientStatus(u16, String),
    Other(String),
}

async fn send_pdp_get(
    client: &Client,
    url: &str,
    api_key: &str,
) -> Result<Option<Value>, PdpHttpError> {
    let resp = client
        .get(url)
        .header("X-API-Key", api_key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| PdpHttpError::Other(format!("pdp request: {e}")))?;

    let status = resp.status();
    if status == StatusCode::NOT_MODIFIED || status == StatusCode::NO_CONTENT {
        return Ok(None);
    }
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Err(PdpHttpError::Auth(format!("pdp auth HTTP {status}")));
    }
    if status.is_client_error() {
        let body = resp.text().await.unwrap_or_default();
        return Err(PdpHttpError::ClientStatus(
            status.as_u16(),
            truncate(&body, 140),
        ));
    }
    if !status.is_success() {
        return Err(PdpHttpError::Other(format!("pdp HTTP {status}")));
    }

    let val: Value = resp
        .json()
        .await
        .map_err(|e| PdpHttpError::Other(format!("pdp JSON: {e}")))?;
    Ok(Some(val))
}

/// Defensywny parser odpowiedzi `/api/v1/operations` obslugujacy zarowno pelne pola OpenAPI,
/// jak i skrocone aliasy PDP (`rt`/`op`, `cc`/`cr`, `tn`, `adm`, `ddm`, `cn`, `st`, `nm`, `pl`, `tr`, `dv`).
pub fn parse_pdp_operations(
    val: &Value,
    is_incremental: bool,
    prev_version: Option<&str>,
) -> PdpOperationsOutcome {
    let data_version = read_stringish(val, &["dataVersion", "dv", "version"])
        .or_else(|| val.get("data").and_then(|d| read_stringish(d, &["dataVersion", "dv"])));

    let timestamp_iso = read_stringish(val, &["timestamp", "generatedAt", "updatedAt", "ts"])
        .unwrap_or_else(|| jiff::Timestamp::now().to_string());

    let items = extract_array(
        val,
        &["trains", "operations", "routes", "rt", "op", "items"],
    );

    if is_incremental && items.is_empty() {
        if let (Some(prev), Some(curr)) = (prev_version, data_version.as_deref()) {
            if prev == curr {
                return PdpOperationsOutcome::NotModified;
            }
        }
    }

    let mut by_trip_id: HashMap<String, RailTripLive> = HashMap::with_capacity(items.len() * 2);
    let mut by_number: HashMap<String, Vec<RailTripLive>> = HashMap::with_capacity(items.len());

    for (idx, item) in items.iter().enumerate() {
        let Some(trip) = parse_single_operation(item, idx) else {
            continue;
        };

        by_trip_id.insert(trip.trip_id.clone(), trip.clone());
        if trip.trip_id.starts_with("PLK_") {
            by_trip_id.insert(format!("pl:{}", trip.trip_id), trip.clone());
        }

        for num in &trip.numbers {
            by_number.entry(num.clone()).or_default().push(trip.clone());
        }
    }

    PdpOperationsOutcome::Updated {
        by_trip_id,
        by_number,
        data_version,
        is_incremental,
        timestamp_iso,
    }
}

fn parse_single_operation(item: &Value, fallback_idx: usize) -> Option<RailTripLive> {
    if !item.is_object() {
        return None;
    }

    let agency = extract_carrier_code(item).unwrap_or_else(|| "PLK".to_string());
    let numbers = extract_numbers(item);
    let start_date = read_stringish(
        item,
        &["startDate", "operatingDate", "departureDate", "date", "sd"],
    );

    let trip_id = read_stringish(
        item,
        &["tripId", "trainId", "operationId", "id", "ti"],
    )
    .unwrap_or_else(|| {
        let primary_num = numbers
            .first()
            .cloned()
            .unwrap_or_else(|| format!("row{fallback_idx}"));
        match start_date.as_deref() {
            Some(d) => format!("PDP_{agency}_{d}_{primary_num}"),
            None => format!("PDP_{agency}_{primary_num}"),
        }
    });

    let status_text = read_stringish(item, &["status", "state"])
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let cancelled = read_bool(item, &["isCancelled", "cancelled", "canceled", "cn"])
        .unwrap_or_else(|| status_text.contains("cancel"));
    let detour = read_bool(item, &["isDetour", "detour", "dt"])
        .unwrap_or_else(|| status_text.contains("detour"));

    let raw_stops = extract_array(item, &["stations", "stops", "stopTimes", "st"]);
    let mut stops: Vec<RailStopUpdate> = Vec::with_capacity(raw_stops.len());
    let mut last_confirmed_seq: Option<i32> = None;
    let mut last_confirmed_station: Option<String> = None;
    let mut last_named_station: Option<String> = None;
    let mut last_confirmed_delay_sec: Option<i32> = None;
    let mut last_any_delay_sec: Option<i32> = None;

    for (idx, st) in raw_stops.iter().enumerate() {
        let seq = read_i64(st, &["sequence", "seq", "stopSequence", "order", "sq"])
            .map(|v| v as i32)
            .unwrap_or((idx + 1) as i32);
        let stop_id = read_stringish(st, &["stationId", "stopId", "id", "si"]);
        let station_name = read_stringish(st, &["stationName", "name", "nm"]);
        let actual_arr = read_stringish(st, &["actualArrival", "aa"]);
        let actual_dep = read_stringish(st, &["actualDeparture", "ad"]);
        let arr = actual_arr
            .clone()
            .or_else(|| read_stringish(st, &["estimatedArrival", "arrival", "scheduledArrival", "ar"]));
        let dep = actual_dep
            .clone()
            .or_else(|| read_stringish(st, &["estimatedDeparture", "departure", "scheduledDeparture", "dp"]));
        let platform = read_stringish(st, &["platform", "pl"]);
        let track = read_stringish(st, &["track", "tr"]);
        let confirmed = read_bool(st, &["confirmed", "isConfirmed", "actual", "passed", "isPassed", "cf"])
            .unwrap_or(actual_arr.is_some() || actual_dep.is_some());
        let stop_cancelled = read_bool(st, &["isCancelled", "cancelled", "canceled", "cn"]).unwrap_or(false);

        let stop_delay = extract_delay_sec(st);
        if let Some(d) = stop_delay {
            last_any_delay_sec = Some(d);
            if confirmed {
                last_confirmed_delay_sec = Some(d);
            }
        }
        if let Some(ref nm) = station_name {
            last_named_station = Some(nm.clone());
            if confirmed {
                last_confirmed_station = Some(nm.clone());
            }
        }
        if confirmed {
            last_confirmed_seq = Some(seq);
        }

        stops.push(RailStopUpdate {
            seq,
            stop_id,
            station_name,
            arr,
            dep,
            platform,
            track,
            confirmed,
            cancelled: stop_cancelled,
        });
    }

    let delay_sec = extract_delay_sec(item)
        .or(last_confirmed_delay_sec)
        .or(last_any_delay_sec)
        .unwrap_or(0);

    let last_station = read_stringish(item, &["lastStation", "currentStation", "ls"])
        .or(last_confirmed_station)
        .or(last_named_station);

    Some(RailTripLive {
        trip_id,
        start_date,
        agency,
        numbers,
        cancelled,
        detour,
        delay_sec,
        last_confirmed_seq,
        last_station,
        stops,
    })
}

/// Defensywny parser odpowiedzi `/api/v1/disruptions`.
pub fn parse_pdp_disruptions(val: &Value, now_ms: i64) -> Vec<RailDisruption> {
    let items = extract_array(val, &["disruptions", "items", "events", "ds", "data"]);
    let mut out = Vec::with_capacity(items.len());

    for (idx, item) in items.iter().enumerate() {
        if !item.is_object() {
            continue;
        }
        if read_bool(item, &["isActive", "active"]) == Some(false) {
            continue;
        }
        if let Some(end_ms) = extract_timestamp_ms(item, &["endTime", "validTo", "endsAt", "et"]) {
            if end_ms < now_ms {
                continue;
            }
        }

        let id = read_stringish(item, &["id", "disruptionId", "code"])
            .unwrap_or_else(|| format!("pdp-disruption-{idx}"));
        let title = read_stringish(item, &["title", "name", "headline", "subject", "tl"])
            .unwrap_or_default();
        let description = read_stringish(item, &["description", "message", "details", "text", "dc"])
            .unwrap_or_default();
        if title.is_empty() && description.is_empty() {
            continue;
        }

        let severity = normalize_disruption_severity(
            read_stringish(item, &["severity", "level", "priority", "sv"]).as_deref(),
        );
        let carriers = extract_string_list(
            item,
            &["carriers", "carrierCodes", "agencies", "cc"],
            &["code", "carrierCode", "id"],
            true,
        );
        let stations = extract_string_list(
            item,
            &["stations", "stationNames", "affectedStations", "st"],
            &["stationName", "name", "nm"],
            false,
        );
        let started_at_ms =
            extract_timestamp_ms(item, &["startedAt", "startTime", "validFrom", "createdAt", "sa"])
                .unwrap_or(now_ms);

        out.push(RailDisruption {
            id,
            title,
            description,
            severity,
            carriers,
            stations,
            started_at_ms,
        });
    }

    out
}

fn extract_array<'a>(val: &'a Value, keys: &[&str]) -> Vec<&'a Value> {
    if let Some(arr) = val.as_array() {
        return arr.iter().collect();
    }
    for key in keys {
        if let Some(arr) = val.get(*key).and_then(Value::as_array) {
            return arr.iter().collect();
        }
    }
    if let Some(data) = val.get("data") {
        if let Some(arr) = data.as_array() {
            return arr.iter().collect();
        }
        for key in keys {
            if let Some(arr) = data.get(*key).and_then(Value::as_array) {
                return arr.iter().collect();
            }
        }
    }
    Vec::new()
}

fn extract_carrier_code(item: &Value) -> Option<String> {
    for key in ["carrierCode", "agencyCode", "agencyId", "cc", "cr", "carrier"] {
        if let Some(v) = item.get(key) {
            if let Some(s) = value_as_nonempty_str(v) {
                return Some(s.to_ascii_uppercase());
            }
            if let Some(obj) = v.as_object() {
                for sub in ["code", "carrierCode", "id", "shortName"] {
                    if let Some(s) = obj.get(sub).and_then(value_as_nonempty_str) {
                        return Some(s.to_ascii_uppercase());
                    }
                }
            }
        }
    }
    None
}

fn extract_numbers(item: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for key in ["numbers", "trainNumbers", "trainNumber", "number", "tn"] {
        let Some(v) = item.get(key) else {
            continue;
        };
        if let Some(arr) = v.as_array() {
            for elem in arr {
                if let Some(s) = value_as_nonempty_str(elem) {
                    push_train_number_tokens(&s, &mut out);
                }
            }
        } else if let Some(s) = value_as_nonempty_str(v) {
            push_train_number_tokens(&s, &mut out);
        }
        if !out.is_empty() {
            break;
        }
    }
    out
}

fn push_train_number_tokens(raw: &str, out: &mut Vec<String>) {
    for token in raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
        let clean = token.trim();
        if clean.is_empty() {
            continue;
        }
        if clean.contains('/') {
            let parts: Vec<&str> = clean.split('/').collect();
            if parts.len() == 2 && !parts[0].is_empty() {
                let first = parts[0].trim();
                if !out.iter().any(|x| x == first) {
                    out.push(first.to_string());
                }
                let second = parts[1].trim();
                if !second.is_empty() && second.chars().all(|c| c.is_ascii_digit()) {
                    let full = if second.len() < first.len() && first.chars().all(|c| c.is_ascii_digit()) {
                        format!("{}{}", &first[..first.len() - second.len()], second)
                    } else {
                        second.to_string()
                    };
                    if !out.iter().any(|x| x == &full) {
                        out.push(full);
                    }
                }
                continue;
            }
        }
        if !out.iter().any(|x| x == clean) {
            out.push(clean.to_string());
        }
    }
}

fn extract_delay_sec(val: &Value) -> Option<i32> {
    if let Some(sec) = read_f64(val, &["delaySec", "delaySeconds", "ds"]) {
        return Some(sec.round() as i32);
    }
    let dep_min = read_f64(val, &["departureDelayMinutes", "ddm"]);
    let arr_min = read_f64(val, &["arrivalDelayMinutes", "adm"]);
    let gen_min = read_f64(val, &["delayMinutes", "delay", "dm"]);
    let minutes = match (dep_min, arr_min) {
        (Some(d), Some(a)) => Some(if d.abs() >= a.abs() { d } else { a }),
        (Some(d), None) => Some(d),
        (None, Some(a)) => Some(a),
        (None, None) => gen_min,
    };
    minutes.map(|m| (m * 60.0).round() as i32)
}

fn extract_string_list(
    item: &Value,
    keys: &[&str],
    nested_keys: &[&str],
    uppercase: bool,
) -> Vec<String> {
    let mut out = Vec::new();
    for key in keys {
        let Some(v) = item.get(*key) else {
            continue;
        };
        if let Some(arr) = v.as_array() {
            for elem in arr {
                let candidate = value_as_nonempty_str(elem).or_else(|| {
                    elem.as_object().and_then(|obj| {
                        nested_keys
                            .iter()
                            .find_map(|nk| obj.get(*nk).and_then(value_as_nonempty_str))
                    })
                });
                if let Some(mut s) = candidate {
                    if uppercase {
                        s = s.to_ascii_uppercase();
                    }
                    if !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
        } else if let Some(raw) = value_as_nonempty_str(v) {
            for part in raw.split(',') {
                let mut s = part.trim().to_string();
                if s.is_empty() {
                    continue;
                }
                if uppercase {
                    s = s.to_ascii_uppercase();
                }
                if !out.contains(&s) {
                    out.push(s);
                }
            }
        }
        if !out.is_empty() {
            break;
        }
    }
    out
}

fn extract_timestamp_ms(item: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        let Some(v) = item.get(*key) else {
            continue;
        };
        if let Some(n) = v.as_i64() {
            // Rozroznienie epoch s vs epoch ms.
            return Some(if n < 10_000_000_000 { n * 1000 } else { n });
        }
        if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(ts) = s.parse::<jiff::Timestamp>() {
                return Some(ts.as_millisecond());
            }
            if let Ok(dt) = s.parse::<jiff::civil::DateTime>() {
                if let Ok(zdt) = dt.in_tz("Europe/Warsaw") {
                    return Some(zdt.timestamp().as_millisecond());
                }
            }
        }
    }
    None
}

fn normalize_disruption_severity(raw: Option<&str>) -> String {
    let s = raw.unwrap_or("").trim().to_ascii_lowercase();
    match s.as_str() {
        "blocking" | "critical" | "severe" | "high" | "3" | "blokada" => "blocking".to_string(),
        "major" | "medium" | "warning" | "moderate" | "2" | "powazne" => "major".to_string(),
        _ => "minor".to_string(),
    }
}

fn read_stringish(val: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(v) = val.get(*key) {
            if let Some(s) = value_as_nonempty_str(v) {
                return Some(s);
            }
        }
    }
    None
}

fn value_as_nonempty_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn read_bool(val: &Value, keys: &[&str]) -> Option<bool> {
    for key in keys {
        let Some(v) = val.get(*key) else {
            continue;
        };
        if let Some(b) = v.as_bool() {
            return Some(b);
        }
        if let Some(n) = v.as_i64() {
            return Some(n != 0);
        }
        if let Some(s) = v.as_str() {
            match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => return Some(true),
                "false" | "0" | "no" => return Some(false),
                _ => {}
            }
        }
    }
    None
}

fn read_i64(val: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        let Some(v) = val.get(*key) else {
            continue;
        };
        if let Some(n) = v.as_i64() {
            return Some(n);
        }
        if let Some(s) = v.as_str() {
            if let Ok(n) = s.trim().parse::<i64>() {
                return Some(n);
            }
        }
    }
    None
}

fn read_f64(val: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        let Some(v) = val.get(*key) else {
            continue;
        };
        if let Some(n) = v.as_f64() {
            if n.is_finite() {
                return Some(n);
            }
        }
        if let Some(s) = v.as_str() {
            if let Ok(n) = s.trim().parse::<f64>() {
                if n.is_finite() {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn truncate(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        trimmed.chars().take(max_chars).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_full_openapi_pdp_operations_payload() {
        let payload = json!({
            "dataVersion": "dv-2026-12-29-1600",
            "timestamp": "2026-12-29T16:00:00Z",
            "trains": [
                {
                    "tripId": "PLK_IC_1610",
                    "startDate": "2026-12-29",
                    "carrierCode": "IC",
                    "trainNumber": "1610/1",
                    "arrivalDelayMinutes": 7,
                    "departureDelayMinutes": 9,
                    "isCancelled": false,
                    "isDetour": false,
                    "stations": [
                        {
                            "sequence": 1,
                            "stationId": "5100069",
                            "stationName": "Wrocław Główny",
                            "actualDeparture": "2026-12-29T15:50:00Z",
                            "platform": "3",
                            "track": "2",
                            "confirmed": true
                        },
                        {
                            "sequence": 2,
                            "stationId": "5100033",
                            "stationName": "Opole Główne",
                            "estimatedArrival": "2026-12-29T16:45:00Z",
                            "platform": "1",
                            "track": "4",
                            "confirmed": false
                        }
                    ]
                }
            ]
        });

        let outcome = parse_pdp_operations(&payload, false, None);
        let PdpOperationsOutcome::Updated {
            by_trip_id,
            by_number,
            data_version,
            is_incremental,
            ..
        } = outcome
        else {
            panic!("Oczekiwano Updated");
        };

        assert!(!is_incremental);
        assert_eq!(data_version.as_deref(), Some("dv-2026-12-29-1600"));
        assert!(by_trip_id.contains_key("PLK_IC_1610"));
        assert!(by_trip_id.contains_key("pl:PLK_IC_1610"));
        assert!(by_number.contains_key("1610"));
        assert!(by_number.contains_key("1611"));

        let trip = &by_trip_id["PLK_IC_1610"];
        assert_eq!(trip.agency, "IC");
        assert_eq!(trip.delay_sec, 540);
        assert_eq!(trip.last_station.as_deref(), Some("Wrocław Główny"));
        assert_eq!(trip.last_confirmed_seq, Some(1));
        assert_eq!(trip.stops[0].platform.as_deref(), Some("3"));
        assert_eq!(trip.stops[0].track.as_deref(), Some("2"));
    }

    #[test]
    fn parses_short_alias_pdp_operations_payload() {
        let payload = json!({
            "dv": 4201,
            "rt": [
                {
                    "cc": "kd",
                    "tn": 69102,
                    "cn": false,
                    "st": [
                        {
                            "sq": 1,
                            "nm": "Legnica",
                            "pl": 2,
                            "tr": 1,
                            "adm": 5,
                            "cf": true
                        },
                        {
                            "sq": 2,
                            "nm": "Wrocław Główny",
                            "pl": "4",
                            "tr": "6",
                            "ddm": 6,
                            "cf": false
                        }
                    ]
                },
                {
                    "cr": "REG",
                    "tn": "77201",
                    "cn": true,
                    "dt": true,
                    "adm": 0
                }
            ]
        });

        let outcome = parse_pdp_operations(&payload, true, Some("4200"));
        let PdpOperationsOutcome::Updated {
            by_number,
            data_version,
            is_incremental,
            ..
        } = outcome
        else {
            panic!("Oczekiwano Updated");
        };

        assert!(is_incremental);
        assert_eq!(data_version.as_deref(), Some("4201"));

        let kd = &by_number["69102"][0];
        assert_eq!(kd.agency, "KD");
        assert_eq!(kd.delay_sec, 300);
        assert_eq!(kd.last_station.as_deref(), Some("Legnica"));
        assert_eq!(kd.stops[0].platform.as_deref(), Some("2"));

        let reg = &by_number["77201"][0];
        assert_eq!(reg.agency, "REG");
        assert!(reg.cancelled);
        assert!(reg.detour);
    }

    #[test]
    fn parses_pdp_disruptions_and_filters_inactive() {
        let now_ms = 1_798_560_000_000;
        let payload = json!({
            "disruptions": [
                {
                    "id": "D-101",
                    "title": "Awaria sieci trakcyjnej",
                    "description": "Ruch jednotorowy na odcinku Wroclaw oraz Opole.",
                    "severity": "major",
                    "carriers": ["IC", "kd"],
                    "stations": [{ "stationName": "Wrocław Główny" }, { "name": "Oława" }],
                    "startedAt": "2026-12-29T15:40:00Z"
                },
                {
                    "id": "D-OLD",
                    "title": "Zakonczone",
                    "description": "Nieaktywne",
                    "isActive": false
                }
            ]
        });

        let list = parse_pdp_disruptions(&payload, now_ms);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "D-101");
        assert_eq!(list[0].severity, "major");
        assert_eq!(list[0].carriers, vec!["IC", "KD"]);
        assert_eq!(list[0].stations, vec!["Wrocław Główny", "Oława"]);
    }
}
