use reqwest::Client;
use std::collections::{HashMap, HashSet};

use crate::models::{CityDelayCoverage, R2StatusSummary, SourceHealthSummary};

const DEFAULT_COOLDOWN_MS: i64 = 30 * 60_000;
const STALE_SOURCE_MS: i64 = 15 * 60_000;
const SILENT_DEGRADE_MS: i64 = 15 * 60_000;
const MIN_DEGRADE_VEHICLES: u32 = 10;
const R2_CONSECUTIVE_ERR_THRESHOLD: u32 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlertKind {
    SourceDown,
    SilentDegradation,
    R2Errors,
    Recovery,
}

impl AlertKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            AlertKind::SourceDown => "source_down",
            AlertKind::SilentDegradation => "silent_degradation",
            AlertKind::R2Errors => "r2_errors",
            AlertKind::Recovery => "recovery",
        }
    }

    pub fn title(&self) -> &'static str {
        match self {
            AlertKind::SourceDown => "Kilometr: awaria zrodla",
            AlertKind::SilentDegradation => "Kilometr: degradacja pola delay",
            AlertKind::R2Errors => "Kilometr: bledy R2",
            AlertKind::Recovery => "Kilometr: powrot do normy",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlertEvent {
    pub key: String,
    pub kind: AlertKind,
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookFormat {
    Discord,
    Ntfy,
    Generic,
}

pub fn detect_webhook_format(url: &str) -> WebhookFormat {
    let lower = url.to_ascii_lowercase();
    if lower.contains("discord.com/api/webhooks/") || lower.contains("discordapp.com/api/webhooks/")
    {
        WebhookFormat::Discord
    } else if lower.contains("ntfy.sh") || lower.contains("/ntfy/") {
        WebhookFormat::Ntfy
    } else {
        WebhookFormat::Generic
    }
}

pub fn build_webhook_payload(format: WebhookFormat, event: &AlertEvent) -> String {
    match format {
        WebhookFormat::Discord => serde_json::json!({ "content": event.message }).to_string(),
        WebhookFormat::Ntfy => event.message.clone(),
        WebhookFormat::Generic => serde_json::json!({
            "text": event.message,
            "kind": event.kind.as_str(),
            "source": event.source,
        })
        .to_string(),
    }
}

pub async fn send_webhook(client: &Client, url: &str, event: &AlertEvent) -> Result<(), String> {
    let format = detect_webhook_format(url);
    let body = build_webhook_payload(format, event);
    let mut req = client.post(url);
    match format {
        WebhookFormat::Discord | WebhookFormat::Generic => {
            req = req.header("Content-Type", "application/json");
        }
        WebhookFormat::Ntfy => {
            req = req
                .header("Content-Type", "text/plain; charset=utf-8")
                .header("Title", event.kind.title());
        }
    }
    let resp = req
        .body(body)
        .send()
        .await
        .map_err(|e| format!("webhook send: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("webhook HTTP {}", resp.status()));
    }
    Ok(())
}

/// Menadzer stanow alertow z cooldownem 30 min per klucz i wykrywaniem recovery.
pub struct AlertManager {
    cooldown_ms: i64,
    active_last_sent: HashMap<String, i64>,
    city_ever_had_delay: HashSet<String>,
    city_zero_delay_since_ms: HashMap<String, i64>,
}

impl Default for AlertManager {
    fn default() -> Self {
        Self::new(DEFAULT_COOLDOWN_MS)
    }
}

impl AlertManager {
    pub fn new(cooldown_ms: i64) -> Self {
        Self {
            cooldown_ms,
            active_last_sent: HashMap::new(),
            city_ever_had_delay: HashSet::new(),
            city_zero_delay_since_ms: HashMap::new(),
        }
    }

    pub fn evaluate(
        &mut self,
        sources: &[SourceHealthSummary],
        coverages: &[CityDelayCoverage],
        r2: &R2StatusSummary,
        now_ms: i64,
    ) -> Vec<AlertEvent> {
        let mut events = Vec::new();

        // 1. Zrodla w circuit_open lub bez sukcesu > 15 min.
        for src in sources {
            let key = format!("source:{}", src.source);
            let stale = src
                .last_success_ms
                .map(|ts| now_ms - ts > STALE_SOURCE_MS)
                .unwrap_or(false);
            let unhealthy = src.circuit_open || stale;

            if unhealthy {
                if self.should_fire(&key, now_ms) {
                    let reason = if src.circuit_open {
                        "circuit_open"
                    } else {
                        "brak sukcesu > 15 min"
                    };
                    let err_info = src
                        .last_error
                        .as_deref()
                        .map(|e| format!(" ({e})"))
                        .unwrap_or_default();
                    events.push(AlertEvent {
                        key: key.clone(),
                        kind: AlertKind::SourceDown,
                        source: src.source.clone(),
                        message: format!("[ALERT] Zrodlo {} niedostepne: {reason}{err_info}", src.source),
                    });
                }
            } else if self.active_last_sent.remove(&key).is_some() {
                events.push(AlertEvent {
                    key,
                    kind: AlertKind::Recovery,
                    source: src.source.clone(),
                    message: format!("[OK] Zrodlo {} wrocilo do normy", src.source),
                });
            }
        }

        // 2. Cicha degradacja pola delay w danych GPS miasta.
        for cov in coverages {
            let key = format!("degrade:{}", cov.city);
            if cov.with_delay_count > 0 {
                self.city_ever_had_delay.insert(cov.city.clone());
                self.city_zero_delay_since_ms.remove(&cov.city);
                if self.active_last_sent.remove(&key).is_some() {
                    events.push(AlertEvent {
                        key,
                        kind: AlertKind::Recovery,
                        source: cov.city.clone(),
                        message: format!(
                            "[OK] Miasto {} znow raportuje opoznienia ({}/{})",
                            cov.city, cov.with_delay_count, cov.total_vehicles
                        ),
                    });
                }
            } else if cov.total_vehicles >= MIN_DEGRADE_VEHICLES
                && cov.with_delay_ratio == 0.0
                && self.city_ever_had_delay.contains(&cov.city)
            {
                let zero_since = *self
                    .city_zero_delay_since_ms
                    .entry(cov.city.clone())
                    .or_insert(now_ms);
                if now_ms - zero_since > SILENT_DEGRADE_MS && self.should_fire(&key, now_ms) {
                    events.push(AlertEvent {
                        key,
                        kind: AlertKind::SilentDegradation,
                        source: cov.city.clone(),
                        message: format!(
                            "[ALERT] Cicha degradacja delay w {}: {} aktywnych pojazdow, 0 z opoznieniem przez > 15 min",
                            cov.city, cov.total_vehicles
                        ),
                    });
                }
            } else {
                // W nocy przy malej liczbie pojazdow nie podnosimy falszywego alertu.
                self.city_zero_delay_since_ms.remove(&cov.city);
            }
        }

        // 3. Bledy publikacji do Cloudflare R2.
        if r2.enabled {
            let r2_key = "r2:errors".to_string();
            if r2.consecutive_errors >= R2_CONSECUTIVE_ERR_THRESHOLD {
                if self.should_fire(&r2_key, now_ms) {
                    let err_info = r2
                        .last_error
                        .as_deref()
                        .map(|e| format!(" ({e})"))
                        .unwrap_or_default();
                    events.push(AlertEvent {
                        key: r2_key,
                        kind: AlertKind::R2Errors,
                        source: "r2".to_string(),
                        message: format!(
                            "[ALERT] Bledy publikacji R2: {} kolejnych bledow{err_info}",
                            r2.consecutive_errors
                        ),
                    });
                }
            } else if r2.consecutive_errors == 0 && self.active_last_sent.remove(&r2_key).is_some() {
                events.push(AlertEvent {
                    key: r2_key,
                    kind: AlertKind::Recovery,
                    source: "r2".to_string(),
                    message: "[OK] Publikacja R2 wrocila do normy".to_string(),
                });
            }
        }

        events
    }

    fn should_fire(&mut self, key: &str, now_ms: i64) -> bool {
        match self.active_last_sent.get(key).copied() {
            Some(last_ms) if now_ms - last_ms < self.cooldown_ms => false,
            _ => {
                self.active_last_sent.insert(key.to_string(), now_ms);
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_r2() -> R2StatusSummary {
        R2StatusSummary {
            enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn detects_and_formats_discord_ntfy_and_generic_webhooks() {
        let ev = AlertEvent {
            key: "source:zbiorkom:wroclaw".to_string(),
            kind: AlertKind::SourceDown,
            source: "zbiorkom:wroclaw".to_string(),
            message: "[ALERT] test".to_string(),
        };

        let d_fmt = detect_webhook_format("https://discord.com/api/webhooks/123/abc");
        assert_eq!(d_fmt, WebhookFormat::Discord);
        let d_json: serde_json::Value =
            serde_json::from_str(&build_webhook_payload(d_fmt, &ev)).unwrap();
        assert_eq!(d_json["content"], "[ALERT] test");

        let n_fmt = detect_webhook_format("https://ntfy.sh/kilometr-alerts");
        assert_eq!(n_fmt, WebhookFormat::Ntfy);
        assert_eq!(build_webhook_payload(n_fmt, &ev), "[ALERT] test");

        let n_self = detect_webhook_format("https://ops.example.com/ntfy/alerts");
        assert_eq!(n_self, WebhookFormat::Ntfy);

        let g_fmt = detect_webhook_format("https://hooks.example.com/alert");
        assert_eq!(g_fmt, WebhookFormat::Generic);
        let g_json: serde_json::Value =
            serde_json::from_str(&build_webhook_payload(g_fmt, &ev)).unwrap();
        assert_eq!(g_json["text"], "[ALERT] test");
        assert_eq!(g_json["kind"], "source_down");
        assert_eq!(g_json["source"], "zbiorkom:wroclaw");
    }

    #[test]
    fn enforces_cooldown_and_emits_recovery_for_source_r2_and_silent_degradation() {
        let mut mgr = AlertManager::new(30 * 60_000);
        let t0 = 1_798_600_000_000_i64;

        let down_src = vec![SourceHealthSummary {
            source: "zbiorkom:wroclaw".to_string(),
            attempts: 5,
            failures: 3,
            consecutive_failures: 3,
            circuit_open: true,
            last_success_ms: Some(t0 - 20 * 60_000),
            last_error: Some("timeout".to_string()),
        }];
        let healthy_cov = vec![CityDelayCoverage {
            city: "wroclaw".to_string(),
            total_vehicles: 120,
            with_delay_count: 100,
            with_delay_ratio: 0.83,
        }];
        let mut r2_bad = empty_r2();
        r2_bad.consecutive_errors = 6;
        r2_bad.last_error = Some("HTTP 500".to_string());

        // Pierwsze wykrycie: source + r2.
        let ev1 = mgr.evaluate(&down_src, &healthy_cov, &r2_bad, t0);
        assert_eq!(ev1.len(), 2);
        assert!(ev1.iter().any(|e| e.kind == AlertKind::SourceDown));
        assert!(ev1.iter().any(|e| e.kind == AlertKind::R2Errors));

        // Po 10 min nadal cooldown: brak duplikatow.
        let ev2 = mgr.evaluate(&down_src, &healthy_cov, &r2_bad, t0 + 10 * 60_000);
        assert!(ev2.is_empty());

        // Po 31 min cooldown wygasl: ponowny alert.
        let ev3 = mgr.evaluate(&down_src, &healthy_cov, &r2_bad, t0 + 31 * 60_000);
        assert_eq!(ev3.len(), 2);

        // Cicha degradacja delay zaczyna sie od t1; po 16 min musi wystapic alert.
        let t1 = t0 + 40 * 60_000;
        let zero_cov = vec![CityDelayCoverage {
            city: "wroclaw".to_string(),
            total_vehicles: 50,
            with_delay_count: 0,
            with_delay_ratio: 0.0,
        }];
        let ok_src = vec![SourceHealthSummary {
            source: "zbiorkom:wroclaw".to_string(),
            attempts: 10,
            failures: 3,
            consecutive_failures: 0,
            circuit_open: false,
            last_success_ms: Some(t1),
            last_error: None,
        }];
        let r2_ok = empty_r2();

        // Recovery dla zrodla i R2, a degradacja dopiero zaczyna liczyc czas.
        let ev4 = mgr.evaluate(&ok_src, &zero_cov, &r2_ok, t1);
        assert_eq!(ev4.len(), 2);
        assert!(ev4.iter().all(|e| e.kind == AlertKind::Recovery));

        let mut ok_src_later = ok_src.clone();
        ok_src_later[0].last_success_ms = Some(t1 + 16 * 60_000);
        let ev5 = mgr.evaluate(&ok_src_later, &zero_cov, &r2_ok, t1 + 16 * 60_000);
        assert_eq!(ev5.len(), 1);
        assert_eq!(ev5[0].kind, AlertKind::SilentDegradation);

        // Powrot opoznien -> recovery degradacji.
        ok_src_later[0].last_success_ms = Some(t1 + 18 * 60_000);
        let ev6 = mgr.evaluate(&ok_src_later, &healthy_cov, &r2_ok, t1 + 18 * 60_000);
        assert_eq!(ev6.len(), 1);
        assert_eq!(ev6[0].kind, AlertKind::Recovery);
        assert_eq!(ev6[0].source, "wroclaw");
    }
}
