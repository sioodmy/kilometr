# Datasety do modelu opoznien

Surowe pliki leza w `datasets/raw/` (ignorowane przez git). Skrypty pobierajace sa w `scripts/datasets/`.
Kopia robocza z pelnym easy-GTFS-RT i pozostalymi zbiorami jest na `stadt@192.168.1.6:~/kilometr-datasets/` (SSH `-i ~/.ssh/kilometr_wsl`).

## Co jest w zbiorze

| Zbior | Miasta | Zakres | Rozmiar lokalnie | Glowny plik |
|---|---|---:|---:|---|
| Pogoda godzinowa | 18 | 2024-01-01..2026-12-31 | 8,9 MB | `raw/weather/<city>.csv.gz` |
| Static GTFS | 18 | snapshot 2027-01-01 | 228 MB | `raw/gtfs-static/<city>/gtfs.zip` |
| easy-GTFS-RT (realized GTFS) | 11 | 2026-07-14..2026-12-31 | 1015 MB (proba) | `raw/easy-gtfs-rt/` |
| Komunikaty pasazerskie | 18 | archiwa 2011..2027 | zob. sekcja 4 | `raw/announcements/<city>.ndjson.gz` |
| Live snapshoty (zbiorkom) | 17/18 | od 2027-01-01 | 84 kB / snapshot | `raw/live-snapshots/<data>/` |
| PKP Intercity delays | kolej | 2026-03-01..2026-05-19 | 64 MB zip | `raw/rail/pkp_intercity_delays_dataset.zip` |
| Dodatkowe zbiory historyczne | Krakow, Gdansk, Poznan, Wroclaw, kolej | 2018..2027 | ok. 4,5 GB (remote) | `raw/extra/`, `raw/rail/spoznienia/` |

## 1. Pogoda historyczna

- Zrodlo: Open-Meteo Archive API (`archive-api.open-meteo.com/v1/archive`, ERA5 `best_match`), bez klucza.
- 18 miast: wszystkie tier 1 z apki (Warszawa, Krakow, Lodz, Wroclaw, Poznan, Trojmiasto, GZM, Szczecin, Lublin, Bialystok, Kielce, Radom, Rzeszow, Olsztyn, Opole) plus Bydgoszcz, Czestochowa, Torun.
- Godzinowo w UTC, 2024-01-01 00:00 do 2026-12-31 23:00, 473 472 wierszy, 0 brakow.
- Punkt miasta liczony tak jak w `backend/src/collectors/weather.rs`: srodek `zbiorkom_bbox` (fallback `center`).
- Kolumny: `city_id, time_utc, epoch_sec, temp_c, humidity_pct, dew_point_c, apparent_temp_c, precip_mm, rain_mm, snowfall_cm, snow_depth_m, weather_code, pressure_hpa, cloud_cover_pct, wind_kmh, gust_kmh`.
- Licencja: CC BY 4.0, darmowe API tylko do uzycia niekomercyjnego (limity 10 000 req/dzien).
- Uwaga: Archive API zwraca `visibility` jako `null`. Historical Forecast API (`historical-forecast-api.open-meteo.com/v1/forecast`) ma realne `visibility` w tym samym okresie, jesli cecha bedzie potrzebna.
- Skrypt: `nix develop .#ci -c node scripts/datasets/fetch-weather.mjs --from=2024-01-01 --to=2026-12-31 --out=datasets/raw/weather`.

## 2. Static GTFS

Snapshot z 2027-01-01. Lacznie 20 plikow ZIP w 18 katalogach miast, manifest z URL, datami `Last-Modified`, rozmiarami i SHA-256 w `raw/gtfs-static/manifest.json`.

| Miasto | Pliki | Licencja |
|---|---|---|
| Warszawa | `gtfs.zip` (mkuran.pl) | ZTM Warszawa data usage terms + ODbL dla shapes |
| Krakow | `gtfs_autobusy.zip`, `gtfs_metro.zip`, `gtfs_tramwaje.zip` (gtfs.ztp.krakow.pl) | CC BY 4.0 |
| Lodz | `gtfs.zip` (otwarte.miasto.lodz.pl) | warunki miasta Lodz |
| Wroclaw | `gtfs.zip` (open-data.cui.wroclaw.pl) | warunki Open Data Wroclaw |
| Poznan | `gtfs.zip` (ztm.poznan.pl) | warunki ZTM Poznan |
| Trojmiasto | `gdansk_gtfs.zip`, `gdynia_gtfs.zip` | CC BY 4.0 |
| GZM | `gtfs.zip` (CKAN GZM, najnowszy rotowany eksport) | CC BY 4.0 |
| Szczecin | `gtfs.zip` (zditm.szczecin.pl) | CC0 1.0 |
| Kielce | `gtfs.zip` (ztm.kielce.pl) | CC BY 4.0 |
| Olsztyn | `gtfs.zip` (gtfs.olsztyn.eu) | MIT |
| Bialystok | `gtfs.zip` (komunikacja.bialystok.pl) | warunki BIP, brak jawnej licencji |
| Opole | `gtfs.zip` (files.girlc.at, mirror ODT) | CC0 1.0 |
| Rzeszow | `gtfs.zip` (kmrzeszow.live) | CC BY 4.0 |
| Lublin | `gtfs.zip` (mkuran.pl) | CC0 1.0 |
| Radom | `gtfs.zip` (mzdik.pl) | regulamin MZDiK Radom |
| Bydgoszcz | `gtfs.zip` (mkuran.pl) | CC0 1.0 |
| Torun | `gtfs.zip` (gtfs.um.torun.pl) | CC0 1.0 |
| Czestochowa | `gtfs.zip` (data.odt.org.pl, mirror oficjalnego) | brak jawnej licencji |

- Skrypt: `nix develop .#ci -c node scripts/datasets/fetch-gtfs-static.mjs` (`--cities=krakow,warszawa`, `--force`).
- Dla GZM skrypt odpytuje CKAN i wybiera zasob ZIP z najnowszym `last_modified` (eksporty sa rotowane w ciagu dnia).
- Archiwa historycznych GTFS static istnieja tez osobno: Wroclaw 96 wersji w Open Data (CC0), Poznan 497 plikow od 2023 przez `getGTFSFile/?file=...`, Opole 298 wersji TransXChange od 2021 (`mzkopole.pl/otwarte-dane/data/YYYY.MM.DD.zip`).

## 3. Historyczne opoznienia: easy-GTFS-RT

Zrodlo: `GISBoost/easy-GTFS-RT` (GitHub Releases, manifest `https://gisboost.github.io/gtfs-dashboard/manifest.json`). Publikuje dzienne "realized GTFS" odtworzone z gtfs-rt `VehiclePositions` (06:00-22:00 czasu lokalnego). Dane pochodne od feedow operatorow, licencje jak w feedach zrodlowych.

Pokrycie 11 miast (stan manifestu 2027-01-01):

| Miasto | Dni | Zakres | Dni z tidy | Lacznie przejazdow/odcinkow w metrykach |
|---|---:|---|---:|---:|
| Warszawa | 143 | 2026-08-02..2026-12-28 | 141 | 538 mln |
| Krakow | 147 | 2026-08-02..2026-12-31 | 146 | 99 mln |
| Lodz | 165 | 2026-07-14..2026-12-31 | 156 | 79 mln |
| Poznan | 153 | 2026-07-15..2026-12-29 | 139 | 46 mln |
| Gdansk | 157 | 2026-07-20..2026-12-31 | 146 | 159 mln |
| Szczecin | 169 | 2026-07-15..2026-12-31 | 152 | 23 mln |
| GZM | 128 | 2026-08-02..2026-12-31 | 127 | 42 mln |
| Lublin | 119 | 2026-08-02..2026-12-31 | 118 | 21 mln |
| Kielce | 149 | 2026-08-02..2026-12-31 | 148 | 19 mln |
| Radom | 120 | 2026-08-02..2026-12-31 | 119 | 7 mln |
| Rzeszow | 150 | 2026-08-02..2026-12-31 | 149 | 15 mln |

Zawartosc `raw/easy-gtfs-rt/`:

- `manifest.json` i `manifest-pl.json`: pelny manifest zrodla i wycinek dla 11 polskich miast.
- `daily_stats.csv`: 1600 wierszy (miasto, dzien), metryki `observations_matched`, `segments_corrected`, `delay_stats` (n_rows, n_changed, pct_changed, mean/mean_abs/stdev/min/max delay).
- `summaries/<city>/<date>_p50_summary.csv`: 1598 plikow per-trasa/dzien (`route_id, n_rows, n_changed, pct_changed, mean_delay_sec, mean_abs_delay_sec, stdev_delay_sec, min_delay_sec, max_delay_sec`).
- `tidy/<city>/<city>_tidy_<date>.csv.gz`: probka 98 dni (ok. 60 MB/miasto, minimum 4 dni) w lokalnym worktree. Pelny backfill wszystkich 1541 plikow tidy (24,7 GB razem z summary) jest na remote w `~/kilometr-datasets/raw/easy-gtfs-rt/tidy/`.
- `index.json`: wykaz pobranych plikow z URL, rozmiarem i SHA-256.

Schemat `tidy` (CSV.gz, jeden wiersz na planowane miniecie przystanku):
`city, service_date, day_type, recording_date, trip_id, route_id, route_short_name, route_group, direction_id, trip_headsign, stop_sequence, stop_id, stop_name, shape_dist_m, sched_arr, sched_dep, obs_time, obs_local, delay_s, seg_time_s, sched_seg_time_s, seg_dist_m, seg_speed_kmh, seg_status, is_first_stop, from_stop_id, from_stop_name, headway_s, sched_headway_s, headway_spans_outage, headway_skips_vehicles, trip_coverage, service_date_offset_days, service_date_plausible`.
Najwazniejsze polaczenie z pogoda: `obs_time` ma format `YYYY-MM-DD HH:MM:SS.ffffff+00:00` (UTC), a `weather/<city>.csv.gz` ma `time_utc` w formacie `YYYY-MM-DDTHH:MM:00`; po zamianie `T` na spacje i ucięciu do godziny dopasowanie w teście wyszlo 5000/5000 wierszy.

Ograniczenia danych:

- Opoznienie jest wnioskowane z `VehiclePositions` dopasowanych do rozkladu, nie pochodzi z TripUpdates. `0` moze oznaczac brak obserwacji.
- Pokrycie 06:00-22:00; czesc dni jest czesciowa lub pusta (np. kilka dni Radomia ma 50 kB). Sprawdzaj `trip_coverage`, `service_date_plausible` i `daily_stats.csv`.
- `route_id`, `stop_id`, `trip_id` pochodza z GTFS uzytego danego dnia; nazwy i `route_short_name` sa w tidy. Wspolrzedne przystankow dolaczaj z `raw/gtfs-static` po `stop_name` (bezpieczniej niz po `stop_id`, bo ID potrafia sie roznic miedzy wersjami, np. Lublin ma w tidy `chodzki-szpital01-k6e5u`, a w current static `0099`). Dla dokladnego mapowania tripow mozna pobrac `<city>_static_gtfs_<date>.zip` z tego samego release easy-GTFS-RT.
- Nie ma tu Wroclawia, Bialegostoku, Gdyni, Bydgoszczy, Czestochowy, Torunia, Olsztyna ani Opola.

Skrypt: `nix develop .#ci -c node scripts/datasets/fetch-easy-gtfsrt.mjs --out=datasets/raw/easy-gtfs-rt --target-mb=60 --min-days=4` (probka) albo `--tidy=all` (wszystkie dni; tryb uzyty na remote).

## 4. Komunikaty pasazerskie

Pobrane skryptem `scripts/datasets/fetch-announcements.mjs` (Node 22, bez zaleznosci; archiwa HTML/RSS/JSON/WP REST). Razem 55 297 rekordow w 18 miastach, 13,2 MB gzip + `manifest.json` (liczniki, zakresy dat, bledy, zrodla).

Rekordy w `raw/announcements/<city>.ndjson.gz`, schema: `city, source, source_type, url, published_at, title, body, lines, fetched_at, raw_id`.

| Miasto | Rekordy | Zakres dat | Uwagi |
|---|---:|---|---|
| Warszawa | 36366 | 2009-06-18..2027-01-01 | WP REST `impediment` + `change` + `posts`, pelna tresc |
| Wroclaw | 5924 | 2013-06-18..2027-01-01 | 489 stron archiwum miejskiego + RSS + MPK, 26 bez daty |
| Torun | 2918 | 2014-08-18..2026-12-30 | HTML `?start` |
| Lublin | 2291 | 2010-10-25..2026-12-30 | 230 stron HTML |
| Szczecin | 2104 | 2016-09-07..2026-12-28 | 211 stron HTML |
| Krakow | 1645 | 2018-03-23..2026-12-30 | roczniki 2021-2026, 80 najnowszych z pelna trescia |
| Bydgoszcz | 1159 | 2013-11-27..2026-12-30 | HTML `?start` |
| Radom | 575 | 2022-01-06..2027-01-04 | offsety archiwum |
| Czestochowa | 532 | 2009-07-11..2026-12-29 | miasto + MPK |
| Opole | 424 | 2022-01-03..2026-12-31 | WP REST kategoria `aktualnosci` |
| Olsztyn | 306 | 2023-07-21..2026-12-30 | RSS `?paged` |
| Poznan | 548 | 2024-05-31..2027-01-04 | archiwum + sitemap (548 wpisow) |
| Rzeszow | 161 | 2025-01-13..2026-12-31 | RSS `?paged` |
| Trojmiasto | 131 | 2026-01-11..2027-01-06 | biezace znt/bsk/RSS, 4 bez daty, brak glebokiego archiwum |
| Kielce | 120 | 2014-05-05..2026-12-31 | paginacja `?start` |
| Lodz | 43 | 2026-10-16..2026-12-14 | plytkie archiwum, 41 rekordow bez daty |
| GZM | 30 | 2024-09-30..2027-01-07 | tylko biezaca lista HTML |
| Bialystok | 20 | 2025-05-15..2026-12-31 | 2 strony HTML |

Pozostale zrodla: `train-archive.eu` nie jest tu uzyte (token); GTFS-RT Service Alerts sa tylko live (poza Warszawa `mkuran.pl/gtfs/warsaw/alerts.json`).

## 5. Live snapshoty zbiorkom.live (uzupelnienie brakow historii)

Dla miast bez historii (Wroclaw, Bialystok, Gdynia, Bydgoszcz, Czestochowa, Torun, Olsztyn, Opole) jedyna droga do wlasnej historii jest nagrywanie live.

- Skrypt: `nix develop .#ci -c node scripts/datasets/collect-live-snapshots.mjs --cities=warszawa,krakow,...` (domyslnie wszystkie 18, `--loops=N --interval-sec=60`).
- Zapis: `raw/live-snapshots/<YYYY-MM-DD>/zbiorkom-positions.ndjson.gz`, kolejne gzip members dopisywane przy kazdym przebiegu.
- Pola: `fetched_at, city, agency, vehicle_id, vehicle_type, vehicle_model, route, brigade, headsign, lat, lon, bearing, delay_s, timestamp_ms, next_stop, next_stop_sched_ms, next_stop_eta_ms, upcoming_count`.
- Pierwszy testowy snapshot: 2027-01-01T22:23:43Z, 1918 pojazdow z 17 miast (Bydgoszcz zwraca 404, brak feedu).
- Licencja/ToS: zbiorkom.live ma wlasny regulamin (atrybucja, brak komercji bez zgody, zakaz hurtowego pobierania). Do wlasnych danych treningowych odpalac z rozsadnym interwalem (60-120 s), a publikacje uzgodnic.
- Archiwum `archiwum.zbiorkom.live` nie jest scrapowane w tym zbiorze (Turnstile + PoW, regulamin zakazuje botow; dostep wymaga kontaktu `admin@zbiorkom.live`).

## 6. Kolej: PKP Intercity delays i spoznienia.me

### PKP Intercity delays (Zenodo)

- DOI `10.5281/zenodo.21700869` (starsza) i `10.5281/zenodo.23283780` (nowsza, z `raw/train_runs.csv`), licencja CC BY 4.0, ZIP 64 MB (po rozpakowaniu ok. 135 MB). Kopia na remote w `~/kilometr-datasets/raw/rail/pkp_intercity_delays_v23283780/pkp_intercity_delays_dataset/`.
- Zakres: 2026-03-01..2026-05-19.
- Zawiera `processed_tabular/train_delays_tabular.parquet` (558 334 wiersze stopow, 57 cech), `graph_and_sequences/` (graf stacji/odcinkow, sekwencje, `splits.json` 23 531/5042/5044), `raw/run_stops.csv` (opoznienia), `raw/run_stop_difficulties.csv` (utrudnienia), `raw/weather.csv` (godzinowa pogoda Open-Meteo), `raw/track_closures.csv`, `raw/speed_warnings.csv`, `examples/dataset_loader_demo.py`.
- Wersja na Kaggle (`marekk13/pkp-intercity-delays-dataset`) ma CC BY-SA 4.0 zamiast CC BY 4.0; nie pobierana.
- `train-archive.eu` ma archiwum TripUpdate od 2026-09-28 (`pl-polish-trains`, `pl-pkp-intercity`, `pl-wkd`), ale pliki wymagaja tokenu (ostatnie 7 dni otwarte, starsze na wniosek). Nie pobrane.

### Spoznienia.me: dzienne kursy PKP Intercity

- API `https://api.spoznienia.me/train-runs?date=YYYY-MM-DD&limit=5000` (bez klucza), od 2025-10-23 do biezacego dnia. Brak opublikowanego ToS/licencji danych (kod MIT).
- Skrypt `scripts/datasets/fetch-spoznienia.mjs` pobral dzienne JSON-y do `~/kilometr-datasets/raw/rail/spoznienia/<date>.json`: 435 dni (2025-10-23..2026-12-31), 200 145 kursow, 61 MB, 0 bledow. Luki w danych zrodla: 2026-03-03, 2026-03-18..20, 2026-03-29, 2026-04-18, 2026-04-21.
- Rekord kursu: `id, date, number, name, category, from_station, to_station, is_domestic, occupancy, scheduled_departure, scheduled_arrival, delay_at_destination`. Szczegoly przystankow (opoznienia na stacjach) sa w osobnym endpointcie `/train-runs/{id}`.

## 7. Dodatkowe zbiory historyczne (remote)

Wszystkie ponizej sa na `stadt@192.168.1.6:~/kilometr-datasets/raw/`:

| Zbior | Miasto | Zakres | Format / rozmiar | Licencja |
|---|---|---|---|---|
| `extra/krakow_2026/dataset.parquet` | Krakow | 2026-12-04..12-18 | Parquet 50 MB, 3,44 mln wierszy, 189 linii | ZTP CC BY 4.0 |
| `extra/krakow_2018/reports/` | Krakow (tramwaje) | 2018-07-23..31, 7 dni | 7 CSV, ok. 505 tys. wierszy | brak LICENSE, projekt badawczy |
| `extra/gdansk_transit_delays/` | Gdansk | 2026-11-04..2027-01-01, 58 dni | 116 Parquet (departures + gps), 529 MB | ZTM Gdansk CC BY |
| `extra/gdansk_2024/repo/` | Gdansk | 2024-11-05, 1 dzien | `GTFS-RT data.csv` 69 MB, 538 tys. wierszy + static GTFS | brak LICENSE |
| `extra/gdansk_departures_2026/` | Gdansk | 2026-12-29..2027-01-01 | 263 gzip CSV, 3,8 MB (prognozy odjazdow) | CC BY (ZTM Gdansk) |
| `extra/kaggle_poznan_2024/dataset.zip` | Poznan | 2024 | CSV 193 kB (punktualnosc) | CC0 |
| `extra/poznan_web/data/` | Poznan | 2026-09 i 2026-11..12 | 12 MB JSON zagregowane per przystanek/linia | brak LICENSE |
| `extra/kaggle_wroclaw_2022/wroclaw-public-transport.zip` | Wroclaw | 2022-04-13..30 | zip 753 MB (po rozpakowaniu 3,56 GB: `positions.csv` + `positions.db`, GPS bez opoznien) | CC BY-SA 4.0 |
| `extra/kaggle_train_delays_2022/dataset.zip` | kolej | 2022-05 | zip 43 MB (po rozpakowaniu `delays.csv` 455 MB, InfoPasazer co 5 min) | CC0 |
| `extra/kaggle_polish_railway_delays/dataset.zip` | kolej | nieznany | 0,9 MB zip (CSV) | MIT |
| `gtfs-static-history/poznan/` | Poznan | 2023-01-01..2027-01-05 | 497 ZIP GTFS static, ok. 4 GB | warunki ZTM Poznan |
| `rail/spoznienia/` | kolej | 2025-10-23.. | JSON per dzien | brak ToS |

Uwaga do Wroclawia 2022: zeby policzyc opoznienia z GPS, trzeba dopasowac pozycje do rozkladu z kwietnia 2022. W publicznym Open Data Wroclawia (API `od2/6`) sa tylko wersje od 2025-11; Mobility Database `mdb-980` tez od 2025-10. Trzeba zdobyc GTFS z 2022 z innego archiwum (Transitland z kluczem lub Wayback/stare OpenMobilityData).

## Braki i nastepne kroki

1. Uruchomic `collect-live-snapshots.mjs` na stałe (cron co 60-120 s) dla 7 miast bez historii: Wroclaw, Bialystok, Gdynia, Czestochowa, Torun, Olsztyn, Opole. Bydgoszcz nie ma publicznego live.
2. Dla Wroclawia, Gdyni, Bialegostoku, Czestochowy, Torunia, Olsztyna, Opola da sie tez korzystac z oficjalnych GTFS-RT (protobuf/JSON) i zapisywac jako dodatkowe zrodlo; skrypt live zbiera teraz JSON zbiorkomu ze wspolnym polem `delay`.
3. Jesli potrzebny pelny easy-GTFS-RT lokalnie: skopiowac z remote `rsync -a -e 'ssh -i ~/.ssh/kilometr_wsl' stadt@192.168.1.6:kilometr-datasets/raw/easy-gtfs-rt/tidy/ datasets/raw/easy-gtfs-rt/tidy/`.
4. Zbiorkom archive dla brakow: jedyne pelne zrodlo historyczne, wymaga zgody na dostep (regulamin zabrania scraperow).
