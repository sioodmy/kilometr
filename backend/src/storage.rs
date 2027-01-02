use rusqlite::{backup::Backup, params, Connection};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tracing::{error, info, warn};

/// Profil historyczny (per linia lub wezel dla danego day_type i godziny).
#[derive(Debug, Clone)]
pub struct HistoricalProfile {
    pub sample_count: u64,
    pub mean_delay_sec: f64,
    pub p90_delay_sec: f64,
    pub late_rate: f64,
    pub ema_delay_sec: f64,
}

impl HistoricalProfile {
    /// Bayesowskie wygladzenie (shrinkage) w strone 0 dla malych probek.
    pub fn shrunk_delay_sec(&self) -> f64 {
        let weight = (self.sample_count as f64) / ((self.sample_count as f64) + 20.0);
        let blended = 0.65 * self.ema_delay_sec + 0.35 * self.mean_delay_sec;
        blended * weight
    }
}

/// Profil historyczny dla pociagu lub zbiorczego przewoznika kolejowego.
#[derive(Debug, Clone)]
pub struct RailHistoricalProfile {
    pub sample_count: u64,
    pub mean_delay_sec: f64,
    pub p90_delay_sec: f64,
    pub late_rate: f64,
    pub cancel_rate: f64,
    pub ema_delay_sec: f64,
}

impl RailHistoricalProfile {
    /// Bayesowskie wygladzenie (shrinkage) w strone 0 dla malych probek.
    pub fn shrunk_delay_sec(&self) -> f64 {
        let weight = (self.sample_count as f64) / ((self.sample_count as f64) + 20.0);
        let blended = 0.65 * self.ema_delay_sec + 0.35 * self.mean_delay_sec;
        blended * weight
    }
}

#[derive(Debug, Clone)]
pub struct LineProfileDelta {
    pub city: String,
    pub line: String,
    pub day_type: String,
    pub hour_bucket: u8,
    pub delay_sec: f64,
    pub is_late: bool,
}

#[derive(Debug, Clone)]
pub struct LineDirProfileDelta {
    pub city: String,
    pub line: String,
    pub direction_key: String,
    pub direction_name: String,
    pub day_type: String,
    pub hour_bucket: u8,
    pub delay_sec: f64,
    pub is_late: bool,
}

#[derive(Debug, Clone)]
pub struct HubProfileDelta {
    pub city: String,
    pub hub_key: String,
    pub hub_name: String,
    pub lat: f64,
    pub lon: f64,
    pub day_type: String,
    pub hour_bucket: u8,
    pub delay_sec: f64,
    pub is_late: bool,
}

#[derive(Debug, Clone)]
pub struct CellProfileDelta {
    pub city: String,
    pub cell_lat: i32,
    pub cell_lon: i32,
    pub day_type: String,
    pub hour_bucket: u8,
    pub delay_sec: f64,
    pub is_late: bool,
}

#[derive(Debug, Clone)]
pub struct RailProfileDelta {
    pub agency: String,
    pub train_key: String,
    pub day_type: String,
    pub hour_bucket: u8,
    pub delay_sec: f64,
    pub is_late: bool,
    pub cancelled: bool,
}

#[derive(Debug, Clone)]
pub struct ObservationRecord {
    pub ts_sec: i64,
    pub city: String,
    pub line: String,
    pub hub_key: Option<String>,
    pub cell_lat: i32,
    pub cell_lon: i32,
    pub delay_sec: i32,
}

#[derive(Debug, Clone)]
pub struct StopSegmentDelta {
    pub city: String,
    pub mode: String,
    pub from_stop_id: String,
    pub to_stop_id: String,
    pub from_stop_name: String,
    pub to_stop_name: String,
    pub day_type: String,
    pub hour_bucket: u8,
    pub scheduled_sec: i32,
    pub actual_sec: f64,
}

#[derive(Debug, Clone)]
pub struct RailStationHotspotDelta {
    pub agency: String,
    pub station_name: String,
    pub day_type: String,
    pub hour_bucket: u8,
    pub delay_gain_sec: f64,
    pub dwell_sec: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct LoadedStopSegment {
    pub from_stop_name: String,
    pub to_stop_name: String,
    pub scheduled_sec: i32,
    pub sample_count: u64,
    pub mean_actual_sec: f64,
    pub ema_actual_sec: f64,
    pub p90_actual_sec: f64,
}

#[derive(Debug, Clone)]
pub struct LoadedRailHotspot {
    pub sample_count: u64,
    pub mean_delay_gain_sec: f64,
    pub ema_delay_gain_sec: f64,
    pub p90_delay_gain_sec: f64,
    pub mean_dwell_sec: f64,
}

#[derive(Debug, Default)]
pub struct PersistenceBatch {
    pub lines: Vec<LineProfileDelta>,
    pub line_dirs: Vec<LineDirProfileDelta>,
    pub hubs: Vec<HubProfileDelta>,
    pub cells: Vec<CellProfileDelta>,
    pub rails: Vec<RailProfileDelta>,
    pub observations: Vec<ObservationRecord>,
    pub stop_segments: Vec<StopSegmentDelta>,
    pub rail_hotspots: Vec<RailStationHotspotDelta>,
}

impl PersistenceBatch {
    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
            && self.line_dirs.is_empty()
            && self.hubs.is_empty()
            && self.cells.is_empty()
            && self.rails.is_empty()
            && self.observations.is_empty()
            && self.stop_segments.is_empty()
            && self.rail_hotspots.is_empty()
    }
}

pub type LineProfileKey = (String, String, String, u8);
pub type LineDirProfileKey = (String, String, String, String, u8);
pub type LineDirMetaKey = (String, String, String);
pub type HubProfileKey = (String, String, String, u8);
pub type CellProfileKey = (String, i32, i32, String, u8);
pub type RailProfileKey = (String, String, String, u8);
pub type HubMetaKey = (String, String);
pub type StopSegmentKey = (String, String, String, String, String, u8);
pub type RailHotspotKey = (String, String, String, u8);

#[derive(Debug, Default)]
pub struct LoadedProfiles {
    pub lines: HashMap<LineProfileKey, HistoricalProfile>,
    pub line_dirs: HashMap<LineDirProfileKey, HistoricalProfile>,
    pub line_dir_meta: HashMap<LineDirMetaKey, String>,
    pub hubs: HashMap<HubProfileKey, HistoricalProfile>,
    pub cells: HashMap<CellProfileKey, HistoricalProfile>,
    pub rails: HashMap<RailProfileKey, RailHistoricalProfile>,
    pub hub_meta: HashMap<HubMetaKey, (String, f64, f64)>,
    pub stop_segments: HashMap<StopSegmentKey, LoadedStopSegment>,
    pub rail_hotspots: HashMap<RailHotspotKey, LoadedRailHotspot>,
}

pub enum StorageCommand {
    WriteBatch(PersistenceBatch),
    Maintenance {
        raw_retention_hours: i64,
        max_db_size_mb: u64,
    },
    Backup {
        dest_path: PathBuf,
        reply: oneshot::Sender<Result<u64, String>>,
    },
    Shutdown,
}

pub struct StorageHandle {
    tx: mpsc::Sender<StorageCommand>,
    db_path: PathBuf,
}

impl StorageHandle {
    pub fn open(db_path: &Path, store_raw_observations: bool) -> Result<(Self, LoadedProfiles), String> {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Nie mozna utworzyc katalogu DB: {e}"))?;
            }
        }
        let conn = open_sqlite(db_path)?;
        init_schema(&conn)?;
        let loaded = load_all_profiles(&conn)?;

        let (tx, mut rx) = mpsc::channel::<StorageCommand>(64);
        let worker_path = db_path.to_path_buf();
        std::thread::Builder::new()
            .name("kilometr-sqlite-writer".to_string())
            .spawn(move || {
                let mut conn = match open_sqlite(&worker_path) {
                    Ok(c) => c,
                    Err(e) => {
                        error!("SQLite writer nie mogl otworzyc bazy: {e}");
                        return;
                    }
                };
                while let Some(cmd) = rx.blocking_recv() {
                    match cmd {
                        StorageCommand::WriteBatch(batch) => {
                            if let Err(e) = apply_batch(&mut conn, &batch, store_raw_observations) {
                                warn!("Blad zapisu batcha SQLite: {e}");
                            }
                        }
                        StorageCommand::Maintenance {
                            raw_retention_hours,
                            max_db_size_mb,
                        } => {
                            if let Err(e) = run_maintenance(
                                &mut conn,
                                &worker_path,
                                raw_retention_hours,
                                max_db_size_mb,
                            ) {
                                warn!("Blad konserwacji SQLite: {e}");
                            }
                        }
                        StorageCommand::Backup { dest_path, reply } => {
                            let res = run_online_backup(&conn, &dest_path);
                            let _ = reply.send(res);
                        }
                        StorageCommand::Shutdown => {
                            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                            break;
                        }
                    }
                }
            })
            .map_err(|e| format!("Nie mozna uruchomic watku SQLite: {e}"))?;

        Ok((
            Self {
                tx,
                db_path: db_path.to_path_buf(),
            },
            loaded,
        ))
    }

    pub async fn send_batch(&self, batch: PersistenceBatch) {
        if batch.is_empty() {
            return;
        }
        if let Err(e) = self.tx.try_send(StorageCommand::WriteBatch(batch)) {
            warn!("Kolejka zapisu SQLite pelna lub zamknieta: {e}");
        }
    }

    pub async fn send_maintenance(&self, raw_retention_hours: i64, max_db_size_mb: u64) {
        let _ = self
            .tx
            .send(StorageCommand::Maintenance {
                raw_retention_hours,
                max_db_size_mb,
            })
            .await;
    }

    /// Wykonuje bezpieczny online backup SQLite bez blokowania WAL, z atomowym rename z pliku .tmp.
    pub async fn backup_to_path(&self, dest: PathBuf) -> Result<u64, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(StorageCommand::Backup {
                dest_path: dest,
                reply: reply_tx,
            })
            .await
            .map_err(|_| "Kanal SQLite zostal zamkniety przed wykonaniem backupu".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Watek SQLite przerwal wykonywanie backupu".to_string())?
    }

    pub async fn shutdown(&self) {
        let _ = self.tx.send(StorageCommand::Shutdown).await;
    }

    pub fn db_size_bytes(&self) -> u64 {
        sqlite_db_size_bytes(&self.db_path)
    }
}

fn run_online_backup(src: &Connection, dest_path: &Path) -> Result<u64, String> {
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Nie mozna utworzyc katalogu backupu: {e}"))?;
        }
    }
    let tmp_path = PathBuf::from(format!("{}.tmp", dest_path.display()));
    let _ = std::fs::remove_file(&tmp_path);

    let copy_result = (|| -> Result<(), String> {
        let mut dst = Connection::open(&tmp_path)
            .map_err(|e| format!("Nie mozna otworzyc pliku tymczasowego backupu: {e}"))?;
        let backup = Backup::new(src, &mut dst)
            .map_err(|e| format!("Blad inicjalizacji SQLite Backup: {e}"))?;
        backup
            .run_to_completion(200, Duration::from_millis(20), None)
            .map_err(|e| format!("Blad kopiowania stron SQLite: {e}"))?;
        Ok(())
    })();

    if let Err(err) = copy_result {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    std::fs::rename(&tmp_path, dest_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("Blad atomowej podmiany backupu: {e}")
    })?;

    std::fs::metadata(dest_path)
        .map(|m| m.len())
        .map_err(|e| format!("Nie mozna odczytac rozmiaru backupu: {e}"))
}

fn sqlite_db_size_bytes(db_path: &Path) -> u64 {
    let main_len = std::fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_len = std::fs::metadata(wal_path).map(|m| m.len()).unwrap_or(0);
    main_len + wal_len
}

fn open_sqlite(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("Blad otwarcia SQLite: {e}"))?;
    // Konfiguracja pod VPS 4GB RAM / Raspberry Pi: WAL, maly cache 32MB, auto_vacuum incremental.
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -32000;
         PRAGMA busy_timeout = 5000;
         PRAGMA auto_vacuum = INCREMENTAL;",
    )
    .map_err(|e| format!("Blad PRAGMA SQLite: {e}"))?;
    Ok(conn)
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS line_delay_profiles (
            city TEXT NOT NULL,
            line TEXT NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_delay_sec REAL NOT NULL DEFAULT 0,
            p90_delay_sec REAL NOT NULL DEFAULT 0,
            late_rate REAL NOT NULL DEFAULT 0,
            ema_delay_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (city, line, day_type, hour_bucket)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS line_dir_delay_profiles (
            city TEXT NOT NULL,
            line TEXT NOT NULL,
            direction_key TEXT NOT NULL,
            direction_name TEXT NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_delay_sec REAL NOT NULL DEFAULT 0,
            p90_delay_sec REAL NOT NULL DEFAULT 0,
            late_rate REAL NOT NULL DEFAULT 0,
            ema_delay_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (city, line, direction_key, day_type, hour_bucket)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS hub_delay_profiles (
            city TEXT NOT NULL,
            hub_key TEXT NOT NULL,
            hub_name TEXT NOT NULL,
            lat REAL NOT NULL,
            lon REAL NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_delay_sec REAL NOT NULL DEFAULT 0,
            p90_delay_sec REAL NOT NULL DEFAULT 0,
            late_rate REAL NOT NULL DEFAULT 0,
            ema_delay_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (city, hub_key, day_type, hour_bucket)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS cell_delay_profiles (
            city TEXT NOT NULL,
            cell_lat INTEGER NOT NULL,
            cell_lon INTEGER NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_delay_sec REAL NOT NULL DEFAULT 0,
            late_rate REAL NOT NULL DEFAULT 0,
            ema_delay_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (city, cell_lat, cell_lon, day_type, hour_bucket)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS rail_delay_profiles (
            agency TEXT NOT NULL,
            train_key TEXT NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_delay_sec REAL NOT NULL DEFAULT 0,
            p90_delay_sec REAL NOT NULL DEFAULT 0,
            late_rate REAL NOT NULL DEFAULT 0,
            cancel_rate REAL NOT NULL DEFAULT 0,
            ema_delay_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (agency, train_key, day_type, hour_bucket)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS delay_observations (
            ts_sec INTEGER NOT NULL,
            city TEXT NOT NULL,
            line TEXT NOT NULL,
            hub_key TEXT,
            cell_lat INTEGER NOT NULL,
            cell_lon INTEGER NOT NULL,
            delay_sec INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_obs_ts ON delay_observations(ts_sec);

        CREATE TABLE IF NOT EXISTS stop_segment_profiles (
            city TEXT NOT NULL,
            mode TEXT NOT NULL,
            from_stop_id TEXT NOT NULL,
            to_stop_id TEXT NOT NULL,
            from_stop_name TEXT NOT NULL,
            to_stop_name TEXT NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            scheduled_sec INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_actual_sec REAL NOT NULL DEFAULT 0,
            ema_actual_sec REAL NOT NULL DEFAULT 0,
            p90_actual_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (city, mode, from_stop_id, to_stop_id, day_type, hour_bucket)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS rail_station_hotspots (
            agency TEXT NOT NULL,
            station_name TEXT NOT NULL,
            day_type TEXT NOT NULL,
            hour_bucket INTEGER NOT NULL,
            sample_count INTEGER NOT NULL DEFAULT 0,
            mean_delay_gain_sec REAL NOT NULL DEFAULT 0,
            ema_delay_gain_sec REAL NOT NULL DEFAULT 0,
            p90_delay_gain_sec REAL NOT NULL DEFAULT 0,
            mean_dwell_sec REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (agency, station_name, day_type, hour_bucket)
        ) WITHOUT ROWID;",
    )
    .map_err(|e| format!("Blad inicjalizacji schematu SQLite: {e}"))?;
    Ok(())
}

fn load_all_profiles(conn: &Connection) -> Result<LoadedProfiles, String> {
    let mut loaded = LoadedProfiles::default();

    {
        let mut stmt = conn
            .prepare(
                "SELECT city, line, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, ema_delay_sec
                 FROM line_delay_profiles",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    (
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u8>(3)?,
                    ),
                    HistoricalProfile {
                        sample_count: row.get::<_, i64>(4)?.max(0) as u64,
                        mean_delay_sec: row.get(5)?,
                        p90_delay_sec: row.get(6)?,
                        late_rate: row.get(7)?,
                        ema_delay_sec: row.get(8)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            loaded.lines.insert(r.0, r.1);
        }
    }

    {
        // Sortowanie po updated_at zachowuje najnowsza czytelna nazwe kierunku.
        let mut stmt = conn
            .prepare(
                "SELECT city, line, direction_key, direction_name, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, ema_delay_sec
                 FROM line_dir_delay_profiles
                 ORDER BY updated_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                let city: String = row.get(0)?;
                let line: String = row.get(1)?;
                let direction_key: String = row.get(2)?;
                let direction_name: String = row.get(3)?;
                let day_type: String = row.get(4)?;
                let hour_bucket: u8 = row.get(5)?;
                let profile = HistoricalProfile {
                    sample_count: row.get::<_, i64>(6)?.max(0) as u64,
                    mean_delay_sec: row.get(7)?,
                    p90_delay_sec: row.get(8)?,
                    late_rate: row.get(9)?,
                    ema_delay_sec: row.get(10)?,
                };
                Ok((
                    city,
                    line,
                    direction_key,
                    direction_name,
                    day_type,
                    hour_bucket,
                    profile,
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            let (city, line, direction_key, direction_name, day_type, hour_bucket, profile) = r;
            loaded
                .line_dir_meta
                .insert((city.clone(), line.clone(), direction_key.clone()), direction_name);
            loaded
                .line_dirs
                .insert((city, line, direction_key, day_type, hour_bucket), profile);
        }
    }

    {
        // Sortowanie po updated_at gwarantuje, ze hub_meta zachowa najaktualniejsza nazwe i wspolrzedne.
        let mut stmt = conn
            .prepare(
                "SELECT city, hub_key, hub_name, lat, lon, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, ema_delay_sec
                 FROM hub_delay_profiles
                 ORDER BY updated_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                let city: String = row.get(0)?;
                let hub_key: String = row.get(1)?;
                let hub_name: String = row.get(2)?;
                let lat: f64 = row.get(3)?;
                let lon: f64 = row.get(4)?;
                let day_type: String = row.get(5)?;
                let hour_bucket: u8 = row.get(6)?;
                let profile = HistoricalProfile {
                    sample_count: row.get::<_, i64>(7)?.max(0) as u64,
                    mean_delay_sec: row.get(8)?,
                    p90_delay_sec: row.get(9)?,
                    late_rate: row.get(10)?,
                    ema_delay_sec: row.get(11)?,
                };
                Ok((city, hub_key, hub_name, lat, lon, day_type, hour_bucket, profile))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            let (city, hub_key, hub_name, lat, lon, day_type, hour_bucket, profile) = r;
            loaded
                .hub_meta
                .insert((city.clone(), hub_key.clone()), (hub_name, lat, lon));
            loaded
                .hubs
                .insert((city, hub_key, day_type, hour_bucket), profile);
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT city, cell_lat, cell_lon, day_type, hour_bucket, sample_count, mean_delay_sec, late_rate, ema_delay_sec
                 FROM cell_delay_profiles",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    (
                        row.get::<_, String>(0)?,
                        row.get::<_, i32>(1)?,
                        row.get::<_, i32>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, u8>(4)?,
                    ),
                    HistoricalProfile {
                        sample_count: row.get::<_, i64>(5)?.max(0) as u64,
                        mean_delay_sec: row.get(6)?,
                        p90_delay_sec: row.get(6)?,
                        late_rate: row.get(7)?,
                        ema_delay_sec: row.get(8)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            loaded.cells.insert(r.0, r.1);
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT agency, train_key, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, cancel_rate, ema_delay_sec
                 FROM rail_delay_profiles",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    (
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u8>(3)?,
                    ),
                    RailHistoricalProfile {
                        sample_count: row.get::<_, i64>(4)?.max(0) as u64,
                        mean_delay_sec: row.get(5)?,
                        p90_delay_sec: row.get(6)?,
                        late_rate: row.get(7)?,
                        cancel_rate: row.get(8)?,
                        ema_delay_sec: row.get(9)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            loaded.rails.insert(r.0, r.1);
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT city, mode, from_stop_id, to_stop_id, from_stop_name, to_stop_name, day_type, hour_bucket, scheduled_sec, sample_count, mean_actual_sec, ema_actual_sec, p90_actual_sec
                 FROM stop_segment_profiles",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    (
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, u8>(7)?,
                    ),
                    LoadedStopSegment {
                        from_stop_name: row.get(4)?,
                        to_stop_name: row.get(5)?,
                        scheduled_sec: row.get(8)?,
                        sample_count: row.get::<_, i64>(9)?.max(0) as u64,
                        mean_actual_sec: row.get(10)?,
                        ema_actual_sec: row.get(11)?,
                        p90_actual_sec: row.get(12)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            loaded.stop_segments.insert(r.0, r.1);
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT agency, station_name, day_type, hour_bucket, sample_count, mean_delay_gain_sec, ema_delay_gain_sec, p90_delay_gain_sec, mean_dwell_sec
                 FROM rail_station_hotspots",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    (
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u8>(3)?,
                    ),
                    LoadedRailHotspot {
                        sample_count: row.get::<_, i64>(4)?.max(0) as u64,
                        mean_delay_gain_sec: row.get(5)?,
                        ema_delay_gain_sec: row.get(6)?,
                        p90_delay_gain_sec: row.get(7)?,
                        mean_dwell_sec: row.get(8)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            loaded.rail_hotspots.insert(r.0, r.1);
        }
    }

    Ok(loaded)
}

fn apply_batch(
    conn: &mut Connection,
    batch: &PersistenceBatch,
    store_raw_observations: bool,
) -> Result<(), String> {
    let now = jiff::Timestamp::now().as_second();
    let tx = conn.transaction().map_err(|e| e.to_string())?;

    if !batch.lines.is_empty() {
        // Przyrostowy upsert online (srednia inkrementalna + EMA + przyblizony p90).
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO line_delay_profiles
                    (city, line, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, ema_delay_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5, ?6, ?5, ?7)
                 ON CONFLICT(city, line, day_type, hour_bucket) DO UPDATE SET
                    sample_count = sample_count + 1,
                    mean_delay_sec = mean_delay_sec + (?5 - mean_delay_sec) / (sample_count + 1),
                    p90_delay_sec = CASE
                        WHEN ?5 > p90_delay_sec THEN p90_delay_sec + 0.12 * (?5 - p90_delay_sec)
                        ELSE p90_delay_sec - 0.015 * (p90_delay_sec - ?5)
                    END,
                    late_rate = late_rate + (?6 - late_rate) / (sample_count + 1),
                    ema_delay_sec = 0.92 * ema_delay_sec + 0.08 * ?5,
                    updated_at = ?7",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.lines {
            let late = if d.is_late { 1.0_f64 } else { 0.0_f64 };
            stmt.execute(params![
                d.city,
                d.line,
                d.day_type,
                d.hour_bucket,
                d.delay_sec,
                late,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if !batch.line_dirs.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO line_dir_delay_profiles
                    (city, line, direction_key, direction_name, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, ema_delay_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?7, ?8, ?7, ?9)
                 ON CONFLICT(city, line, direction_key, day_type, hour_bucket) DO UPDATE SET
                    direction_name = ?4,
                    sample_count = sample_count + 1,
                    mean_delay_sec = mean_delay_sec + (?7 - mean_delay_sec) / (sample_count + 1),
                    p90_delay_sec = CASE
                        WHEN ?7 > p90_delay_sec THEN p90_delay_sec + 0.12 * (?7 - p90_delay_sec)
                        ELSE p90_delay_sec - 0.015 * (p90_delay_sec - ?7)
                    END,
                    late_rate = late_rate + (?8 - late_rate) / (sample_count + 1),
                    ema_delay_sec = 0.92 * ema_delay_sec + 0.08 * ?7,
                    updated_at = ?9",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.line_dirs {
            let late = if d.is_late { 1.0_f64 } else { 0.0_f64 };
            stmt.execute(params![
                d.city,
                d.line,
                d.direction_key,
                d.direction_name,
                d.day_type,
                d.hour_bucket,
                d.delay_sec,
                late,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if !batch.hubs.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO hub_delay_profiles
                    (city, hub_key, hub_name, lat, lon, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, ema_delay_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8, ?9, ?8, ?10)
                 ON CONFLICT(city, hub_key, day_type, hour_bucket) DO UPDATE SET
                    hub_name = ?3,
                    lat = 0.9 * lat + 0.1 * ?4,
                    lon = 0.9 * lon + 0.1 * ?5,
                    sample_count = sample_count + 1,
                    mean_delay_sec = mean_delay_sec + (?8 - mean_delay_sec) / (sample_count + 1),
                    p90_delay_sec = CASE
                        WHEN ?8 > p90_delay_sec THEN p90_delay_sec + 0.12 * (?8 - p90_delay_sec)
                        ELSE p90_delay_sec - 0.015 * (p90_delay_sec - ?8)
                    END,
                    late_rate = late_rate + (?9 - late_rate) / (sample_count + 1),
                    ema_delay_sec = 0.92 * ema_delay_sec + 0.08 * ?8,
                    updated_at = ?10",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.hubs {
            let late = if d.is_late { 1.0_f64 } else { 0.0_f64 };
            stmt.execute(params![
                d.city,
                d.hub_key,
                d.hub_name,
                d.lat,
                d.lon,
                d.day_type,
                d.hour_bucket,
                d.delay_sec,
                late,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if !batch.cells.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO cell_delay_profiles
                    (city, cell_lat, cell_lon, day_type, hour_bucket, sample_count, mean_delay_sec, late_rate, ema_delay_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?6, ?8)
                 ON CONFLICT(city, cell_lat, cell_lon, day_type, hour_bucket) DO UPDATE SET
                    sample_count = sample_count + 1,
                    mean_delay_sec = mean_delay_sec + (?6 - mean_delay_sec) / (sample_count + 1),
                    late_rate = late_rate + (?7 - late_rate) / (sample_count + 1),
                    ema_delay_sec = 0.92 * ema_delay_sec + 0.08 * ?6,
                    updated_at = ?8",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.cells {
            let late = if d.is_late { 1.0_f64 } else { 0.0_f64 };
            stmt.execute(params![
                d.city,
                d.cell_lat,
                d.cell_lon,
                d.day_type,
                d.hour_bucket,
                d.delay_sec,
                late,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if !batch.rails.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO rail_delay_profiles
                    (agency, train_key, day_type, hour_bucket, sample_count, mean_delay_sec, p90_delay_sec, late_rate, cancel_rate, ema_delay_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5, ?6, ?7, ?5, ?8)
                 ON CONFLICT(agency, train_key, day_type, hour_bucket) DO UPDATE SET
                    sample_count = sample_count + 1,
                    mean_delay_sec = mean_delay_sec + (?5 - mean_delay_sec) / (sample_count + 1),
                    p90_delay_sec = CASE
                        WHEN ?5 > p90_delay_sec THEN p90_delay_sec + 0.12 * (?5 - p90_delay_sec)
                        ELSE p90_delay_sec - 0.015 * (p90_delay_sec - ?5)
                    END,
                    late_rate = late_rate + (?6 - late_rate) / (sample_count + 1),
                    cancel_rate = cancel_rate + (?7 - cancel_rate) / (sample_count + 1),
                    ema_delay_sec = 0.92 * ema_delay_sec + 0.08 * ?5,
                    updated_at = ?8",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.rails {
            let late = if d.is_late { 1.0_f64 } else { 0.0_f64 };
            let canc = if d.cancelled { 1.0_f64 } else { 0.0_f64 };
            stmt.execute(params![
                d.agency,
                d.train_key,
                d.day_type,
                d.hour_bucket,
                d.delay_sec,
                late,
                canc,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if store_raw_observations && !batch.observations.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO delay_observations (ts_sec, city, line, hub_key, cell_lat, cell_lon, delay_sec)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(|e| e.to_string())?;
        for o in &batch.observations {
            stmt.execute(params![
                o.ts_sec,
                o.city,
                o.line,
                o.hub_key,
                o.cell_lat,
                o.cell_lon,
                o.delay_sec
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if !batch.stop_segments.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO stop_segment_profiles
                    (city, mode, from_stop_id, to_stop_id, from_stop_name, to_stop_name, day_type, hour_bucket, scheduled_sec, sample_count, mean_actual_sec, ema_actual_sec, p90_actual_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?10, ?10, ?11)
                 ON CONFLICT(city, mode, from_stop_id, to_stop_id, day_type, hour_bucket) DO UPDATE SET
                    from_stop_name = ?5,
                    to_stop_name = ?6,
                    scheduled_sec = ?9,
                    sample_count = sample_count + 1,
                    mean_actual_sec = mean_actual_sec + (?10 - mean_actual_sec) / (sample_count + 1),
                    ema_actual_sec = 0.88 * ema_actual_sec + 0.12 * ?10,
                    p90_actual_sec = CASE
                        WHEN ?10 > p90_actual_sec THEN p90_actual_sec + 0.135 * (?10 - p90_actual_sec)
                        ELSE p90_actual_sec - 0.015 * (p90_actual_sec - ?10)
                    END,
                    updated_at = ?11",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.stop_segments {
            stmt.execute(params![
                d.city,
                d.mode,
                d.from_stop_id,
                d.to_stop_id,
                d.from_stop_name,
                d.to_stop_name,
                d.day_type,
                d.hour_bucket,
                d.scheduled_sec,
                d.actual_sec,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    if !batch.rail_hotspots.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO rail_station_hotspots
                    (agency, station_name, day_type, hour_bucket, sample_count, mean_delay_gain_sec, ema_delay_gain_sec, p90_delay_gain_sec, mean_dwell_sec, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5, ?5, COALESCE(?6, 0.0), ?7)
                 ON CONFLICT(agency, station_name, day_type, hour_bucket) DO UPDATE SET
                    sample_count = sample_count + 1,
                    mean_delay_gain_sec = mean_delay_gain_sec + (?5 - mean_delay_gain_sec) / (sample_count + 1),
                    ema_delay_gain_sec = 0.88 * ema_delay_gain_sec + 0.12 * ?5,
                    p90_delay_gain_sec = CASE
                        WHEN ?5 > p90_delay_gain_sec THEN p90_delay_gain_sec + 0.135 * (?5 - p90_delay_gain_sec)
                        ELSE p90_delay_gain_sec - 0.015 * (p90_delay_gain_sec - ?5)
                    END,
                    mean_dwell_sec = CASE
                        WHEN ?6 IS NULL THEN mean_dwell_sec
                        WHEN mean_dwell_sec <= 0 THEN ?6
                        ELSE 0.8 * mean_dwell_sec + 0.2 * ?6
                    END,
                    updated_at = ?7",
            )
            .map_err(|e| e.to_string())?;
        for d in &batch.rail_hotspots {
            stmt.execute(params![
                d.agency,
                d.station_name,
                d.day_type,
                d.hour_bucket,
                d.delay_gain_sec,
                d.dwell_sec,
                now
            ])
            .map_err(|e| e.to_string())?;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn run_maintenance(
    conn: &mut Connection,
    db_path: &Path,
    raw_retention_hours: i64,
    max_db_size_mb: u64,
) -> Result<(), String> {
    let now_sec = jiff::Timestamp::now().as_second();
    let cutoff = now_sec - raw_retention_hours.max(1) * 3600;
    let deleted = conn
        .execute(
            "DELETE FROM delay_observations WHERE ts_sec < ?1",
            params![cutoff],
        )
        .map_err(|e| e.to_string())?;

    // Usuwamy jednorazowe komorki szumu starsze niz 14 dni, zeby baza i backup R2 nie puchly.
    let stale_cell_cutoff = now_sec - 14 * 86_400;
    let deleted_cells = conn
        .execute(
            "DELETE FROM cell_delay_profiles WHERE sample_count <= 2 AND updated_at < ?1",
            params![stale_cell_cutoff],
        )
        .map_err(|e| e.to_string())?;
    let deleted_segments = conn
        .execute(
            "DELETE FROM stop_segment_profiles WHERE sample_count <= 2 AND updated_at < ?1",
            params![stale_cell_cutoff],
        )
        .map_err(|e| e.to_string())?;
    let deleted_hotspots = conn
        .execute(
            "DELETE FROM rail_station_hotspots WHERE sample_count <= 2 AND updated_at < ?1",
            params![stale_cell_cutoff],
        )
        .map_err(|e| e.to_string())?;

    // Twarde zabezpieczenie dysku: jesli baza przekroczy prog, skracamy surowe obserwacje.
    let size_mb = sqlite_db_size_bytes(db_path) / (1024 * 1024);
    if size_mb > max_db_size_mb {
        let aggressive_cutoff = now_sec - 6 * 3600;
        let extra = conn
            .execute(
                "DELETE FROM delay_observations WHERE ts_sec < ?1",
                params![aggressive_cutoff],
            )
            .map_err(|e| e.to_string())?;
        warn!("Przekroczono limit DB ({size_mb} MB > {max_db_size_mb} MB), usunieto {extra} rekordow");
    }

    let _ = conn.execute_batch("PRAGMA incremental_vacuum(500); PRAGMA wal_checkpoint(PASSIVE);");
    if deleted > 0 || deleted_cells > 0 || deleted_segments > 0 || deleted_hotspots > 0 {
        info!(
            "Konserwacja SQLite: usunieto {deleted} starych obserwacji, {deleted_cells} komorek szumu, {deleted_segments} segmentow, {deleted_hotspots} hotspotow kolejowych, rozmiar DB={size_mb} MB"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn storage_loads_rails_and_hub_meta_skips_raw_when_disabled_and_runs_online_backup() {
        let base = std::env::temp_dir().join(format!(
            "kilometr-storage-test-{}",
            jiff::Timestamp::now().as_nanosecond()
        ));
        let db_path = base.join("delays.db");
        let backup_path = base.join("backup.db");

        let (handle, initial) = StorageHandle::open(&db_path, false).expect("open db");
        assert!(initial.rails.is_empty());
        assert!(initial.hub_meta.is_empty());

        let batch = PersistenceBatch {
            lines: vec![LineProfileDelta {
                city: "wroclaw".to_string(),
                line: "D".to_string(),
                day_type: "weekday".to_string(),
                hour_bucket: 8,
                delay_sec: 240.0,
                is_late: true,
            }],
            line_dirs: vec![LineDirProfileDelta {
                city: "wroclaw".to_string(),
                line: "D".to_string(),
                direction_key: "os sobieskiego".to_string(),
                direction_name: "Os. Sobieskiego".to_string(),
                day_type: "weekday".to_string(),
                hour_bucket: 8,
                delay_sec: 260.0,
                is_late: true,
            }],
            hubs: vec![HubProfileDelta {
                city: "wroclaw".to_string(),
                hub_key: "pl grunwaldzki".to_string(),
                hub_name: "pl. Grunwaldzki".to_string(),
                lat: 51.1112,
                lon: 17.0604,
                day_type: "weekday".to_string(),
                hour_bucket: 8,
                delay_sec: 210.0,
                is_late: true,
            }],
            cells: Vec::new(),
            rails: vec![RailProfileDelta {
                agency: "KD".to_string(),
                train_key: "69102".to_string(),
                day_type: "weekday".to_string(),
                hour_bucket: 8,
                delay_sec: 300.0,
                is_late: true,
                cancelled: false,
            }],
            observations: vec![ObservationRecord {
                ts_sec: 1_798_560_000,
                city: "wroclaw".to_string(),
                line: "D".to_string(),
                hub_key: Some("pl grunwaldzki".to_string()),
                cell_lat: 16225,
                cell_lon: 3412,
                delay_sec: 240,
            }],
            stop_segments: Vec::new(),
            rail_hotspots: Vec::new(),
        };

        handle.send_batch(batch).await;
        // Online backup wykonuje sie w kolejce za WriteBatch, wiec gwarantuje zapisanie batcha.
        let backup_len = handle
            .backup_to_path(backup_path.clone())
            .await
            .expect("online backup");
        assert!(backup_len > 0);
        assert!(backup_path.exists());
        assert!(!PathBuf::from(format!("{}.tmp", backup_path.display())).exists());

        handle.shutdown().await;

        // Otwieramy plik backupu i weryfikujemy wczytanie rails, hub_meta oraz brak surowych obserwacji.
        let conn = open_sqlite(&backup_path).expect("open backup");
        let obs_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM delay_observations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(obs_count, 0);

        let loaded = load_all_profiles(&conn).expect("load backup profiles");
        assert_eq!(loaded.lines.len(), 1);
        assert_eq!(loaded.line_dirs.len(), 1);
        assert_eq!(
            loaded
                .line_dir_meta
                .get(&(
                    "wroclaw".to_string(),
                    "D".to_string(),
                    "os sobieskiego".to_string()
                ))
                .map(String::as_str),
            Some("Os. Sobieskiego")
        );
        assert_eq!(loaded.hubs.len(), 1);
        assert_eq!(loaded.rails.len(), 1);
        let meta = loaded
            .hub_meta
            .get(&("wroclaw".to_string(), "pl grunwaldzki".to_string()))
            .expect("hub_meta");
        assert_eq!(meta.0, "pl. Grunwaldzki");
        let rail = loaded
            .rails
            .get(&(
                "KD".to_string(),
                "69102".to_string(),
                "weekday".to_string(),
                8,
            ))
            .expect("rail profile");
        assert_eq!(rail.sample_count, 1);
        assert!(rail.shrunk_delay_sec() > 0.0);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn maintenance_prunes_stale_low_sample_cells_only() {
        let base = std::env::temp_dir().join(format!(
            "kilometr-maint-test-{}",
            jiff::Timestamp::now().as_nanosecond()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let db_path = base.join("delays.db");
        let mut conn = open_sqlite(&db_path).expect("open");
        init_schema(&conn).expect("schema");

        let now = jiff::Timestamp::now().as_second();
        let old = now - 20 * 86_400;
        let fresh = now - 2 * 86_400;

        conn.execute(
            "INSERT INTO cell_delay_profiles VALUES ('wroclaw', 1, 1, 'weekday', 8, 1, 100.0, 0.0, 100.0, ?1)",
            params![old],
        ).unwrap();
        conn.execute(
            "INSERT INTO cell_delay_profiles VALUES ('wroclaw', 1, 2, 'weekday', 8, 2, 120.0, 0.0, 120.0, ?1)",
            params![old],
        ).unwrap();
        conn.execute(
            "INSERT INTO cell_delay_profiles VALUES ('wroclaw', 1, 3, 'weekday', 8, 3, 120.0, 0.0, 120.0, ?1)",
            params![old],
        ).unwrap();
        conn.execute(
            "INSERT INTO cell_delay_profiles VALUES ('wroclaw', 1, 4, 'weekday', 8, 1, 120.0, 0.0, 120.0, ?1)",
            params![fresh],
        ).unwrap();

        run_maintenance(&mut conn, &db_path, 48, 4096).expect("maintenance");

        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM cell_delay_profiles", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 2);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn stop_segments_and_rail_hotspots_round_trip_and_maintenance() {
        let base = std::env::temp_dir().join(format!(
            "kilometr-corridor-storage-test-{}",
            jiff::Timestamp::now().as_nanosecond()
        ));
        let db_path = base.join("delays.db");
        let backup_path = base.join("backup.db");

        let (handle, initial) = StorageHandle::open(&db_path, false).expect("open db");
        assert!(initial.stop_segments.is_empty());
        assert!(initial.rail_hotspots.is_empty());

        let mut batch = PersistenceBatch::default();
        batch.stop_segments.push(StopSegmentDelta {
            city: "wroclaw".to_string(),
            mode: "tram".to_string(),
            from_stop_id: "s1".to_string(),
            to_stop_id: "s2".to_string(),
            from_stop_name: "Rynek".to_string(),
            to_stop_name: "Swidnicka".to_string(),
            day_type: "weekday".to_string(),
            hour_bucket: 8,
            scheduled_sec: 90,
            actual_sec: 140.0,
        });
        batch.stop_segments.push(StopSegmentDelta {
            city: "wroclaw".to_string(),
            mode: "tram".to_string(),
            from_stop_id: "s1".to_string(),
            to_stop_id: "s2".to_string(),
            from_stop_name: "Rynek".to_string(),
            to_stop_name: "Swidnicka".to_string(),
            day_type: "weekday".to_string(),
            hour_bucket: 8,
            scheduled_sec: 90,
            actual_sec: 160.0,
        });
        batch.rail_hotspots.push(RailStationHotspotDelta {
            agency: "PKP".to_string(),
            station_name: "Wroclaw Glowny".to_string(),
            day_type: "weekday".to_string(),
            hour_bucket: 8,
            delay_gain_sec: 240.0,
            dwell_sec: None,
        });
        batch.rail_hotspots.push(RailStationHotspotDelta {
            agency: "PKP".to_string(),
            station_name: "Wroclaw Glowny".to_string(),
            day_type: "weekday".to_string(),
            hour_bucket: 8,
            delay_gain_sec: 360.0,
            dwell_sec: Some(120.0),
        });

        handle.send_batch(batch).await;
        // Backup czeka w kolejce za WriteBatch, wiec gwarantuje utrwalenie obu tabel przed odczytem.
        handle
            .backup_to_path(backup_path.clone())
            .await
            .expect("sync backup");
        handle.shutdown().await;

        let mut conn = open_sqlite(&backup_path).expect("reopen backup");
        let loaded = load_all_profiles(&conn).expect("load profiles");
        let seg_key = (
            "wroclaw".to_string(),
            "tram".to_string(),
            "s1".to_string(),
            "s2".to_string(),
            "weekday".to_string(),
            8u8,
        );
        let seg = loaded.stop_segments.get(&seg_key).expect("segment loaded");
        assert_eq!(seg.sample_count, 2);
        assert_eq!(seg.from_stop_name, "Rynek");
        assert_eq!(seg.to_stop_name, "Swidnicka");
        assert_eq!(seg.scheduled_sec, 90);
        assert!((seg.mean_actual_sec - 150.0).abs() < 0.01);

        let hs_key = (
            "PKP".to_string(),
            "Wroclaw Glowny".to_string(),
            "weekday".to_string(),
            8u8,
        );
        let hs = loaded.rail_hotspots.get(&hs_key).expect("hotspot loaded");
        assert_eq!(hs.sample_count, 2);
        assert!((hs.mean_delay_gain_sec - 300.0).abs() < 0.01);
        assert!((hs.mean_dwell_sec - 120.0).abs() < 0.01);

        let now = jiff::Timestamp::now().as_second();
        let old = now - 20 * 86_400;
        let fresh = now - 2 * 86_400;

        conn.execute(
            "INSERT INTO stop_segment_profiles VALUES ('wroclaw', 'bus', 'a', 'b', 'A', 'B', 'weekday', 9, 60, 1, 90.0, 90.0, 90.0, ?1)",
            params![old],
        ).unwrap();
        conn.execute(
            "INSERT INTO stop_segment_profiles VALUES ('wroclaw', 'bus', 'c', 'd', 'C', 'D', 'weekday', 9, 60, 3, 90.0, 90.0, 90.0, ?1)",
            params![old],
        ).unwrap();
        conn.execute(
            "INSERT INTO stop_segment_profiles VALUES ('wroclaw', 'bus', 'e', 'f', 'E', 'F', 'weekday', 9, 60, 1, 90.0, 90.0, 90.0, ?1)",
            params![fresh],
        ).unwrap();

        conn.execute(
            "INSERT INTO rail_station_hotspots VALUES ('KD', 'Legnica', 'weekday', 9, 2, 120.0, 120.0, 120.0, 60.0, ?1)",
            params![old],
        ).unwrap();
        conn.execute(
            "INSERT INTO rail_station_hotspots VALUES ('KD', 'Opole', 'weekday', 9, 4, 120.0, 120.0, 120.0, 60.0, ?1)",
            params![old],
        ).unwrap();

        run_maintenance(&mut conn, &db_path, 48, 4096).expect("maintenance");

        let seg_remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM stop_segment_profiles", [], |r| r.get(0))
            .unwrap();
        assert_eq!(seg_remaining, 3);

        let hs_remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM rail_station_hotspots", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hs_remaining, 2);

        let _ = std::fs::remove_dir_all(&base);
    }
}
