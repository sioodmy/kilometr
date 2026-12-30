use flate2::read::GzDecoder;
use jiff::civil::Weekday;
use reqwest::{Client, StatusCode};
use rusqlite::{params, Connection, OpenFlags};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use tracing::{info, warn};

use crate::analytics::{canonical_plk_trip_id, parse_iso_sec_of_day, wrapped_time_delta};
use crate::models::{RailStopUpdate, RailTripLive};

const MIN_DELAY_SEC: i32 = -600;
const MAX_DELAY_SEC: i32 = 18_000;
const FUTURE_GRACE_MS: i64 = 300_000;

#[derive(Debug, Default)]
struct LoadedSchedule {
    date_yyyymmdd: String,
    by_trip_seq: HashMap<(String, i32), (i32, i32)>,
    stop_names: HashMap<String, String>,
}

/// Indeks rozkladu kolejowego (z kilometr-gtfs-polska.db) do wyliczania realnych opoznien z mkuran.pl.
pub struct RailScheduleIndex {
    db_path: PathBuf,
    etag: RwLock<String>,
    data: RwLock<LoadedSchedule>,
}

impl RailScheduleIndex {
    pub fn new(db_path: PathBuf) -> Self {
        Self {
            db_path,
            etag: RwLock::new(String::new()),
            data: RwLock::new(LoadedSchedule::default()),
        }
    }

    /// Tworzy indeks i od razu wczytuje rozklad dla podanej chwili (glownie do testow i startu z cache).
    pub fn from_db_path(db_path: &Path, now_ms: i64) -> Result<Self, String> {
        let idx = Self::new(db_path.to_path_buf());
        idx.reload_for_date(now_ms)?;
        Ok(idx)
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn current_date(&self) -> String {
        self.data
            .read()
            .map(|g| g.date_yyyymmdd.clone())
            .unwrap_or_default()
    }

    pub fn entry_count(&self) -> usize {
        self.data.read().map(|g| g.by_trip_seq.len()).unwrap_or(0)
    }

    /// Wczytuje istniejacy plik polska-gtfs.db z dysku dla dzisiejszej daty Europe/Warsaw.
    pub fn reload_for_date(&self, now_ms: i64) -> Result<usize, String> {
        let loaded = load_active_schedule(&self.db_path, now_ms)?;
        let count = loaded.by_trip_seq.len();
        if let Ok(mut guard) = self.data.write() {
            *guard = loaded;
        }
        Ok(count)
    }

    /// Pobiera i atomowo podmienia polska-gtfs.db z obsluga ETag oraz bezpiecznym fallbackiem przy bledzie.
    pub async fn refresh_from_url(
        &self,
        client: &Client,
        url: &str,
        now_ms: i64,
    ) -> Result<bool, String> {
        let last_etag = self.etag.read().map(|g| g.clone()).unwrap_or_default();
        let mut req = client.get(url);
        if !last_etag.is_empty() {
            req = req.header("If-None-Match", &last_etag);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("polska_gtfs download: {e}"))?;

        if resp.status() == StatusCode::NOT_MODIFIED {
            let today = warsaw_yyyymmdd(now_ms);
            if self.current_date() != today && self.db_path.exists() {
                let count = self.reload_for_date(now_ms)?;
                info!(date = %today, entries = count, "Przeladowano rozklad kolejowy na nowa dobe");
            }
            return Ok(false);
        }

        if !resp.status().is_success() {
            return Err(format!("polska_gtfs HTTP {}", resp.status()));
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
            .map_err(|e| format!("polska_gtfs body: {e}"))?;

        let db_path = self.db_path.clone();
        let loaded = tokio::task::spawn_blocking(move || {
            decompress_verify_and_swap(&gz_bytes, &db_path, now_ms)
        })
        .await
        .map_err(|e| format!("polska_gtfs join: {e}"))??;

        let count = loaded.by_trip_seq.len();
        let stops = loaded.stop_names.len();
        if let Ok(mut guard) = self.data.write() {
            *guard = loaded;
        }
        if !new_etag.is_empty() {
            if let Ok(mut etag_guard) = self.etag.write() {
                *etag_guard = new_etag;
            }
        }
        info!(
            entries = count,
            stops,
            path = %self.db_path.display(),
            "Zaktualizowano rozklad kolejowy z GTFS"
        );
        Ok(true)
    }

    /// Wylicza opoznienie pociagu na podstawie ostatniego potwierdzonego (lub ostatniego przeszlego) przystanku.
    pub fn compute_trip_delay(
        &self,
        trip: &RailTripLive,
        now_ms: i64,
    ) -> Option<(i32, Option<String>)> {
        let guard = self.data.read().ok()?;
        if guard.by_trip_seq.is_empty() {
            return None;
        }

        let canon_id = canonical_plk_trip_id(&trip.trip_id);
        let chosen = pick_reference_stop(&trip.stops, now_ms)?;
        let &(sched_arr, sched_dep) = guard.by_trip_seq.get(&(canon_id, chosen.seq))?;

        // Porownujemy rzeczywisty przyjazd z rozkladowym arr_sec, albo odjazd z dep_sec.
        let (actual_sec, sched_sec) = if let Some(arr_iso) = chosen.arr.as_deref() {
            (parse_iso_sec_of_day(arr_iso)?, sched_arr)
        } else if let Some(dep_iso) = chosen.dep.as_deref() {
            (parse_iso_sec_of_day(dep_iso)?, sched_dep)
        } else {
            return None;
        };

        let delay_sec = wrapped_time_delta(actual_sec, sched_sec);
        if !(MIN_DELAY_SEC..=MAX_DELAY_SEC).contains(&delay_sec) {
            return None;
        }

        let last_station = chosen.station_name.clone().or_else(|| {
            chosen.stop_id.as_deref().and_then(|sid| {
                guard
                    .stop_names
                    .get(sid)
                    .or_else(|| sid.strip_prefix("pl:").and_then(|s| guard.stop_names.get(s)))
                    .cloned()
            })
        });

        Some((delay_sec, last_station))
    }

    /// Uzupelnia delay_sec i last_station dla indeksow zwroconych przez fetch_plk_updates.
    pub fn apply_delays_to_feed(
        &self,
        by_trip_id: &mut HashMap<String, RailTripLive>,
        by_number: &mut HashMap<String, Vec<RailTripLive>>,
        now_ms: i64,
    ) -> usize {
        if self.entry_count() == 0 {
            return 0;
        }

        let mut cache: HashMap<String, Option<(i32, Option<String>)>> = HashMap::new();
        let mut matched = 0usize;

        for trip in by_trip_id.values_mut() {
            let computed = cache
                .entry(trip.trip_id.clone())
                .or_insert_with(|| self.compute_trip_delay(trip, now_ms));
            if let Some((delay_sec, ref last_station)) = *computed {
                trip.delay_sec = delay_sec;
                if trip.last_station.is_none() {
                    trip.last_station = last_station.clone();
                }
                matched += 1;
            }
        }

        for list in by_number.values_mut() {
            for trip in list.iter_mut() {
                let computed = cache
                    .entry(trip.trip_id.clone())
                    .or_insert_with(|| self.compute_trip_delay(trip, now_ms));
                if let Some((delay_sec, ref last_station)) = *computed {
                    trip.delay_sec = delay_sec;
                    if trip.last_station.is_none() {
                        trip.last_station = last_station.clone();
                    }
                }
            }
        }

        matched
    }
}

/// Wyznacza sciezke lokalnej kopii bazy rozkladu obok glownej bazy SQLite backendu.
pub fn polska_gtfs_db_path(main_db_path: &Path) -> PathBuf {
    match main_db_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join("polska-gtfs.db"),
        _ => PathBuf::from("polska-gtfs.db"),
    }
}

fn pick_reference_stop(stops: &[RailStopUpdate], now_ms: i64) -> Option<&RailStopUpdate> {
    if let Some(confirmed) = stops
        .iter()
        .rev()
        .find(|s| s.confirmed && !s.cancelled && (s.arr.is_some() || s.dep.is_some()))
    {
        return Some(confirmed);
    }

    let cutoff_ms = now_ms + FUTURE_GRACE_MS;
    stops.iter().rev().find(|s| {
        if s.cancelled {
            return false;
        }
        let Some(iso) = s.arr.as_deref().or(s.dep.as_deref()) else {
            return false;
        };
        iso.parse::<jiff::Timestamp>()
            .map(|ts| ts.as_millisecond() <= cutoff_ms)
            .unwrap_or(false)
    })
}

fn decompress_verify_and_swap(
    gz_bytes: &[u8],
    dest_path: &Path,
    now_ms: i64,
) -> Result<LoadedSchedule, String> {
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Nie mozna utworzyc katalogu dla polska-gtfs.db: {e}"))?;
        }
    }

    let tmp_path = PathBuf::from(format!("{}.tmp", dest_path.display()));
    let _ = std::fs::remove_file(&tmp_path);

    let write_res = (|| -> Result<(), String> {
        let mut decoder = GzDecoder::new(gz_bytes);
        let mut out = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("Nie mozna utworzyc pliku tymczasowego GTFS: {e}"))?;
        std::io::copy(&mut decoder, &mut out)
            .map_err(|e| format!("Blad dekompresji gzip polska-gtfs: {e}"))?;
        out.flush()
            .map_err(|e| format!("Blad zapisu polska-gtfs.tmp: {e}"))?;
        let _ = out.sync_all();
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    // Weryfikujemy nowy plik przed podmiana, zeby uszkodzony pobrany obraz nie zniszczyl sprawnej bazy.
    let loaded = match load_active_schedule(&tmp_path, now_ms) {
        Ok(data) => data,
        Err(err) => {
            let _ = std::fs::remove_file(&tmp_path);
            warn!("Odrzucono uszkodzony plik polska-gtfs.db.tmp: {err}");
            return Err(err);
        }
    };

    std::fs::rename(&tmp_path, dest_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("Blad atomowej podmiany polska-gtfs.db: {e}")
    })?;

    Ok(loaded)
}

fn load_active_schedule(db_path: &Path, now_ms: i64) -> Result<LoadedSchedule, String> {
    if !db_path.exists() {
        return Err(format!("Brak pliku bazy GTFS: {}", db_path.display()));
    }

    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Blad otwarcia polska-gtfs.db read-only: {e}"))?;

    let (today, weekday) = warsaw_date_and_weekday(now_ms);
    let active_services = load_active_services(&conn, &today, weekday)?;

    let mut stop_names: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT stop_id, name FROM stops")
            .map_err(|e| format!("Blad zapytania stops: {e}"))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| format!("Blad odczytu stops: {e}"))?;
        for row in rows.flatten() {
            stop_names.insert(row.0, row.1);
        }
    }

    let mut trip_map: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT trip_id, service_id FROM trips")
            .map_err(|e| format!("Blad zapytania trips: {e}"))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| format!("Blad odczytu trips: {e}"))?;
        for row in rows.flatten() {
            let (trip_id, service_id) = row;
            if active_services.contains(&service_id) {
                trip_map.insert(trip_id.clone(), canonical_plk_trip_id(&trip_id));
            }
        }
    }

    let mut by_trip_seq: HashMap<(String, i32), (i32, i32)> = HashMap::new();
    if !trip_map.is_empty() {
        let mut stmt = conn
            .prepare("SELECT trip_id, seq, arr_sec, dep_sec FROM stop_times")
            .map_err(|e| format!("Blad zapytania stop_times: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, i32>(2)?,
                    row.get::<_, i32>(3)?,
                ))
            })
            .map_err(|e| format!("Blad odczytu stop_times: {e}"))?;
        for row in rows.flatten() {
            let (raw_trip_id, seq, arr_sec, dep_sec) = row;
            if let Some(canon_id) = trip_map.get(&raw_trip_id) {
                by_trip_seq.insert((canon_id.clone(), seq), (arr_sec, dep_sec));
            }
        }
    }

    Ok(LoadedSchedule {
        date_yyyymmdd: today,
        by_trip_seq,
        stop_names,
    })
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
    {
        let sql = format!(
            "SELECT service_id FROM calendar
             WHERE {day_col} = 1
               AND (start_date = '' OR start_date <= ?1)
               AND (end_date = '' OR end_date >= ?1)"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Blad zapytania calendar: {e}"))?;
        let rows = stmt
            .query_map(params![today], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Blad odczytu calendar: {e}"))?;
        for sid in rows.flatten() {
            active.insert(sid);
        }
    }

    {
        let mut stmt = conn
            .prepare("SELECT service_id, exc FROM calendar_dates WHERE date = ?1")
            .map_err(|e| format!("Blad zapytania calendar_dates: {e}"))?;
        let rows = stmt
            .query_map(params![today], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i32>(1)?))
            })
            .map_err(|e| format!("Blad odczytu calendar_dates: {e}"))?;
        for row in rows.flatten() {
            match row.1 {
                1 => {
                    active.insert(row.0);
                }
                2 => {
                    active.remove(&row.0);
                }
                _ => {}
            }
        }
    }

    Ok(active)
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

fn warsaw_yyyymmdd(now_ms: i64) -> String {
    warsaw_date_and_weekday(now_ms).0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_synthetic_polska_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        // Schemat zgodny z cloudflare/scripts/build-polska.mjs.
        conn.execute_batch(
            "CREATE TABLE stops (
                wheelchair_boarding INTEGER NOT NULL DEFAULT 0,
                stop_id TEXT PRIMARY KEY NOT NULL,
                code TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL,
                lat REAL NOT NULL,
                lon REAL NOT NULL,
                norm TEXT NOT NULL,
                weight INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE trips (
                wheelchair_accessible INTEGER NOT NULL DEFAULT 0,
                trip_id TEXT PRIMARY KEY NOT NULL,
                route_id TEXT NOT NULL,
                service_id TEXT NOT NULL,
                headsign TEXT NOT NULL DEFAULT '',
                direction INTEGER NOT NULL DEFAULT 0,
                shape TEXT NOT NULL DEFAULT '',
                train_number TEXT NOT NULL DEFAULT '',
                train_name TEXT NOT NULL DEFAULT '',
                category TEXT NOT NULL DEFAULT '',
                agency TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE stop_times (
                trip_id TEXT NOT NULL,
                stop_id TEXT NOT NULL,
                arr_sec INTEGER NOT NULL,
                dep_sec INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                platform TEXT NOT NULL DEFAULT '',
                track TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (trip_id, seq)
            ) WITHOUT ROWID;
            CREATE TABLE calendar (
                service_id TEXT PRIMARY KEY NOT NULL,
                mon INTEGER NOT NULL DEFAULT 0,
                tue INTEGER NOT NULL DEFAULT 0,
                wed INTEGER NOT NULL DEFAULT 0,
                thu INTEGER NOT NULL DEFAULT 0,
                fri INTEGER NOT NULL DEFAULT 0,
                sat INTEGER NOT NULL DEFAULT 0,
                sun INTEGER NOT NULL DEFAULT 0,
                start_date TEXT NOT NULL DEFAULT '',
                end_date TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE calendar_dates (
                service_id TEXT NOT NULL,
                date TEXT NOT NULL,
                exc INTEGER NOT NULL
            );
            CREATE INDEX idx_caldate_date ON calendar_dates (date);

            INSERT INTO stops VALUES (0, '5100069', '', 'Wrocław Główny', 51.098, 17.036, 'wroclaw glowny', 100);
            INSERT INTO stops VALUES (0, '5100001', '', 'Warszawa Centralna', 52.228, 21.003, 'warszawa centralna', 100);

            -- 2026-06-03 to sroda.
            INSERT INTO calendar VALUES ('S_CAL', 0, 0, 1, 0, 0, 0, 0, '20260601', '20260630');
            INSERT INTO calendar VALUES ('S_EXCL', 0, 0, 1, 0, 0, 0, 0, '20260601', '20260630');
            INSERT INTO calendar_dates VALUES ('S_EXC1', '20260603', 1);
            INSERT INTO calendar_dates VALUES ('S_EXCL', '20260603', 2);

            -- 14:00 CEST (UTC+2) = 50400 s.
            INSERT INTO trips VALUES (0, 'pl:PLK_IC_1610_LEG1', 'R1', 'S_CAL', 'Warszawa', 0, '', '1610', '', 'IC', 'IC');
            INSERT INTO stop_times VALUES ('pl:PLK_IC_1610_LEG1', '5100069', 50400, 50520, 2, '', '');

            -- Pociag z exc=1 na ujemne opoznienie (-180 s).
            INSERT INTO trips VALUES (0, 'PLK_KD_69102', 'R2', 'S_EXC1', 'Legnica', 0, '', '69102', '', 'KD', 'KD');
            INSERT INTO stop_times VALUES ('PLK_KD_69102', '5100069', 50400, 50460, 1, '', '');

            -- Pociag wykluczony przez exc=2.
            INSERT INTO trips VALUES (0, 'PLK_IC_9999', 'R3', 'S_EXCL', 'Gdansk', 0, '', '9999', '', 'IC', 'IC');
            INSERT INTO stop_times VALUES ('PLK_IC_9999', '5100069', 50400, 50460, 1, '', '');

            -- Pociag nocny przez polnoc (23:55 = 86100 s).
            INSERT INTO trips VALUES (0, 'PLK_TLK_100', 'R4', 'S_CAL', 'Szczecin', 0, '', '100', '', 'TLK', 'IC');
            INSERT INTO stop_times VALUES ('PLK_TLK_100', '5100001', 86100, 86220, 5, '', '');
            -- 24:05 = 86700 s.
            INSERT INTO stop_times VALUES ('PLK_TLK_100', '5100069', 86700, 86760, 6, '', '');",
        )
        .unwrap();
    }

    #[test]
    fn computes_positive_negative_midnight_wrap_and_rejects_outliers() {
        let base = std::env::temp_dir().join(format!(
            "kilometr-rail-sched-test-{}",
            jiff::Timestamp::now().as_nanosecond()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let db_path = base.join("polska-gtfs.db");
        create_synthetic_polska_db(&db_path);

        // 2026-06-03 14:10 CEST = 2026-06-03T12:10:00Z.
        let now_ms = "2026-06-03T12:10:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        let idx = RailScheduleIndex::from_db_path(&db_path, now_ms).expect("load db");

        // Dodatnie opoznienie +420 s (14:07 CEST vs 14:00 CEST) i mapowanie PLK_ -> pl:PLK_..._LEG1.
        let delayed = RailTripLive {
            trip_id: "PLK_IC_1610".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "IC".to_string(),
            numbers: vec!["1610".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 0,
            last_confirmed_seq: Some(2),
            last_station: None,
            stops: vec![RailStopUpdate {
                seq: 2,
                stop_id: Some("5100069".to_string()),
                station_name: None,
                arr: Some("2026-06-03T12:07:00Z".to_string()),
                dep: None,
                platform: None,
                track: None,
                confirmed: true,
                cancelled: false,
            }],
        };
        let (delay, station) = idx.compute_trip_delay(&delayed, now_ms).expect("delayed");
        assert_eq!(delay, 420);
        assert_eq!(station.as_deref(), Some("Wrocław Główny"));

        // Ujemne opoznienie -180 s (przed czasem) i brak confirmed (fallback po now_ms + 300 s).
        let early = RailTripLive {
            trip_id: "PLK_KD_69102".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "KD".to_string(),
            numbers: vec!["69102".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 0,
            last_confirmed_seq: None,
            last_station: None,
            stops: vec![RailStopUpdate {
                seq: 1,
                stop_id: Some("pl:5100069".to_string()),
                station_name: None,
                arr: Some("2026-06-03T11:57:00Z".to_string()),
                dep: None,
                platform: None,
                track: None,
                confirmed: false,
                cancelled: false,
            }],
        };
        let (early_delay, early_station) = idx.compute_trip_delay(&early, now_ms).expect("early");
        assert_eq!(early_delay, -180);
        assert_eq!(early_station.as_deref(), Some("Wrocław Główny"));

        // Wykluczony kurs (exc = 2) nie trafia do indeksu.
        let excluded = RailTripLive {
            trip_id: "PLK_IC_9999".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "IC".to_string(),
            numbers: vec!["9999".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 0,
            last_confirmed_seq: Some(1),
            last_station: None,
            stops: vec![RailStopUpdate {
                seq: 1,
                stop_id: Some("5100069".to_string()),
                station_name: None,
                arr: Some("2026-06-03T12:05:00Z".to_string()),
                dep: None,
                platform: None,
                track: None,
                confirmed: true,
                cancelled: false,
            }],
        };
        assert!(idx.compute_trip_delay(&excluded, now_ms).is_none());

        // Zawiniecie polnocy: 00:05 CEST (22:05Z) vs 23:55 CEST -> +600 s.
        let midnight = RailTripLive {
            trip_id: "PLK_TLK_100".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "IC".to_string(),
            numbers: vec!["100".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 0,
            last_confirmed_seq: Some(5),
            last_station: None,
            stops: vec![RailStopUpdate {
                seq: 5,
                stop_id: Some("5100001".to_string()),
                station_name: None,
                arr: Some("2026-06-03T22:05:00Z".to_string()),
                dep: None,
                platform: None,
                track: None,
                confirmed: true,
                cancelled: false,
            }],
        };
        let (mid_delay, mid_station) = idx.compute_trip_delay(&midnight, now_ms).expect("midnight");
        assert_eq!(mid_delay, 600);
        assert_eq!(mid_station.as_deref(), Some("Warszawa Centralna"));

        // Outlier (+6 h = 21600 s > 18000 s) zostaje odrzucony.
        let outlier = RailTripLive {
            trip_id: "PLK_IC_1610".to_string(),
            start_date: Some("2026-06-03".to_string()),
            agency: "IC".to_string(),
            numbers: vec!["1610".to_string()],
            cancelled: false,
            detour: false,
            delay_sec: 0,
            last_confirmed_seq: Some(2),
            last_station: None,
            stops: vec![RailStopUpdate {
                seq: 2,
                stop_id: Some("5100069".to_string()),
                station_name: None,
                arr: Some("2026-06-03T18:00:00Z".to_string()),
                dep: None,
                platform: None,
                track: None,
                confirmed: true,
                cancelled: false,
            }],
        };
        assert!(idx.compute_trip_delay(&outlier, now_ms).is_none());

        // Test apply_delays_to_feed.
        let mut by_trip = HashMap::new();
        let mut by_num = HashMap::new();
        by_trip.insert("PLK_IC_1610".to_string(), delayed.clone());
        by_num.insert("1610".to_string(), vec![delayed]);
        let count = idx.apply_delays_to_feed(&mut by_trip, &mut by_num, now_ms);
        assert_eq!(count, 1);
        assert_eq!(by_trip["PLK_IC_1610"].delay_sec, 420);
        assert_eq!(by_num["1610"][0].delay_sec, 420);
        assert_eq!(
            by_trip["PLK_IC_1610"].last_station.as_deref(),
            Some("Wrocław Główny")
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
