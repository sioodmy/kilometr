"""Wspolne definicje cech, kalendarza swiat, pogody i komunikatow dla UT-Nowcast.

Kazda funkcja tutaj ma dokladny odpowiednik 1-do-1 w TypeScript w aplikacji
mobilnej (src/services/routing/delayModel.ts), aby nie bylo rozjazdu trening/produkcja.
"""

from __future__ import annotations

import datetime as dt
import math
import re
import unicodedata

# Stale polskie swieta ustawowe (zgodne z polishDayTypeForDate w delayTelemetry.ts).
FIXED_PL_HOLIDAYS = {
    (1, 1),   # Nowy Rok
    (1, 6),   # Trzech Kroli
    (5, 1),   # Swieto Pracy
    (5, 3),   # Konstytucji 3 Maja
    (8, 15),  # Wniebowziecie
    (11, 1),  # Wszystkich Swietych
    (11, 11), # Niepodleglosci
    (12, 24), # Wigilia (ustawowo wolna od 2025)
    (12, 25), # Boze Narodzenie 1
    (12, 26), # Boze Narodzenie 2
}

# Nazwy cech w scislej kolejnosci wektora wejsciowego modelu (85 cech, zero ID miast/linii!).
FEATURE_NAMES: list[str] = [
    # 1. Topologia i fizyka kursu docelowego (wylacznie statyczny GTFS + zegar t)
    "is_tram",
    "is_pre_departure",
    "sched_progress",
    "elapsed_sched_min",
    "remaining_sched_min",
    "trip_duration_min",
    "trip_num_stops",
    "stops_passed_sched",
    "sched_headway_min",
    "trip_length_km",
    "sched_speed_kmh",
    "stop_density_per_km",
    "rel_dist_from_center",
    "cur_stop_degree",
    "past_max_stop_degree",
    "past_mean_stop_degree",
    "is_inbound",
    # 2. Pole pojazdow tej samej linii (Regime A; 0 / brak w Regime B)
    "same_dir_count",
    "same_dir_weighted_delay",
    "same_dir_median_delay",
    "same_dir_p90_delay",
    "same_dir_std_delay",
    "same_dir_ahead_delay",
    "same_dir_ahead_gap_min",
    "same_dir_behind_delay",
    "same_dir_behind_gap_min",
    "same_dir_delay_rate_proj",
    "opp_dir_count",
    "opp_dir_median_delay",
    # 3. Pole wspolnego korytarza / przystankow INNYCH linii (klucz dla Regime B)
    "past_edge_same_mode_count",
    "past_edge_same_mode_mean_delay",
    "past_stop_same_mode_count",
    "past_stop_same_mode_recency_delay",
    "past_stop_same_mode_p90_delay",
    "past_stop_same_mode_max_delay",
    "past_stop_all_mode_mean_delay",
    "ahead_stop_same_mode_delay",
    "corridor_delay_rate_proj",
    # 4. Wieloskalowe pole przestrzenno-kierunkowe i calkowanie wzdluz trasy
    "sp_500m_same_count",
    "sp_500m_same_delay",
    "sp_500m_aligned_delay",
    "sp_1500m_same_count",
    "sp_1500m_same_idw_delay",
    "sp_1500m_aligned_count",
    "sp_1500m_aligned_delay",
    "sp_1500m_cross_mode_delay",
    "sp_3500m_same_idw_delay",
    "sp_mid_corridor_idw_delay",
    "sp_origin_1000m_idw_delay",
    "path_integral_rate_proj",
    "path_max_local_delay",
    # 5. Globalny stan ruchu w miescie (znormalizowany zero-shot)
    "city_mode_active_count",
    "city_mode_mean_delay",
    "city_mode_median_delay",
    "city_mode_p75_delay",
    "city_mode_p90_delay",
    "city_mode_std_delay",
    "city_mode_late2m_frac",
    "city_mode_late5m_frac",
    "city_all_mean_delay",
    "city_mode_delay_rate_proj",
    # 6. Czas, kalendarz i polskie swieta
    "hour_sin",
    "hour_cos",
    "hour2_sin",
    "hour2_cos",
    "dow_sin",
    "dow_cos",
    "is_saturday",
    "is_sunday_or_holiday",
    "is_friday",
    "is_polish_holiday",
    "is_bridge_day",
    "is_summer_break",
    "month_sin",
    "month_cos",
    # 7. Pogoda live (zgodna z R2CityWeather / Open-Meteo; odporna na offline)
    "weather_available",
    "temp_c",
    "is_freezing",
    "precip_mm",
    "snowfall_cm",
    "weather_severity",
    # 8. Komunikaty pasazerskie / utrudnienia (odporne na brak danych)
    "ann_line_emergency",
    "ann_line_detour",
    "ann_city_emergency_3h",
    "ann_city_disruption_24h",
]

# Cechy pojedynczego sasiada w tensorze dla sieci Spatial Cross-Attention (K=16 x 14).
NEIGHBOR_DIM = 14
MAX_NEIGHBORS = 16

EMERGENCY_RE = re.compile(
    r"awari|kolizj|wypadk|wykolej|zablokow|zatrzyman|brak przejazdu|utrudnien|"
    r"pozar|interwencj|zerwani|uszkodzeni|blokad|wstrzyman|stoj[ae]",
    re.IGNORECASE,
)
DETOUR_RE = re.compile(
    r"objazd|remont|prace|zamkniet|zmian[ay]?\s+tras|zawieszon|wylaczon|przebudow|roboty",
    re.IGNORECASE,
)
ENDED_PREFIX_RE = re.compile(r"^\s*zakonczon[eo]\s*[-\u2013\u2014:]*\s*", re.IGNORECASE)


def normalize_polish(text: str) -> str:
    if not text:
        return ""
    s = text.replace("ł", "l").replace("Ł", "L")
    s = unicodedata.normalize("NFKD", s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()
    return s


def easter_sunday(year: int) -> dt.date:
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return dt.date(year, month, day)


def polish_holidays_for_year(year: int) -> set[dt.date]:
    hols = {dt.date(year, m, d) for m, d in FIXED_PL_HOLIDAYS}
    e = easter_sunday(year)
    for delta in (0, 1, 49, 60):
        hols.add(e + dt.timedelta(days=delta))
    return hols


def calendar_features(local_dt: dt.datetime) -> dict[str, float]:
    d = local_dt.date()
    hols = polish_holidays_for_year(d.year)
    # Obsluga przelomu roku dla dni mostkowych (31.12 / 02.01).
    hols_adj = hols | polish_holidays_for_year(d.year - 1) | polish_holidays_for_year(d.year + 1)
    is_hol = d in hols
    dow = d.weekday()  # 0=Mon..6=Sun
    is_sat = 1.0 if (dow == 5 and not is_hol) else 0.0
    is_sun_or_hol = 1.0 if (dow == 6 or is_hol) else 0.0
    is_fri = 1.0 if (dow == 4 and not is_hol) else 0.0
    is_bridge = 1.0 if (
        not is_hol
        and dow < 5
        and (
            (d - dt.timedelta(days=1)) in hols_adj
            or (d + dt.timedelta(days=1)) in hols_adj
            or (d.month == 12 and 22 <= d.day <= 31)
        )
    ) else 0.0
    is_summer = 1.0 if d.month in (7, 8) else 0.0

    hour_frac = local_dt.hour + local_dt.minute / 60.0 + local_dt.second / 3600.0
    h_rad = 2.0 * math.pi * hour_frac / 24.0
    dow_rad = 2.0 * math.pi * dow / 7.0
    m_rad = 2.0 * math.pi * (d.month - 1 + (d.day - 1) / 31.0) / 12.0

    return {
        "hour_sin": math.sin(h_rad),
        "hour_cos": math.cos(h_rad),
        "hour2_sin": math.sin(2.0 * h_rad),
        "hour2_cos": math.cos(2.0 * h_rad),
        "dow_sin": math.sin(dow_rad),
        "dow_cos": math.cos(dow_rad),
        "is_saturday": is_sat,
        "is_sunday_or_holiday": is_sun_or_hol,
        "is_friday": is_fri,
        "is_polish_holiday": 1.0 if is_hol else 0.0,
        "is_bridge_day": is_bridge,
        "is_summer_break": is_summer,
        "month_sin": math.sin(m_rad),
        "month_cos": math.cos(m_rad),
    }


def classify_weather_severity(
    temp_c: float, precip_mm: float, snowfall_cm: float, weather_code: int
) -> float:
    """Identyczna klasyfikacja jak backend/src/collectors/weather.rs."""
    if temp_c <= 0.5 and (
        precip_mm >= 0.1
        or snowfall_cm >= 0.1
        or weather_code in (56, 57, 66, 67, 71, 72, 73, 74, 75, 76, 77, 85, 86)
    ):
        return 3.0  # freezing
    if snowfall_cm >= 0.1 or weather_code in (71, 72, 73, 74, 75, 76, 77, 85, 86):
        return 2.0  # snow
    if precip_mm >= 0.3 or weather_code in (
        51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 80, 81, 82, 95, 96, 97, 98, 99
    ):
        return 1.0  # rain
    return 0.0  # dry


def classify_announcement_text(title: str, body: str) -> tuple[bool, bool]:
    """Zwraca (is_emergency, is_detour_or_works) z normalizowanego tekstu komunikatu."""
    raw_title = ENDED_PREFIX_RE.sub("", title or "")
    text = normalize_polish(f"{raw_title} {(body or '')[:400]}")
    is_em = bool(EMERGENCY_RE.search(text))
    is_det = bool(DETOUR_RE.search(text))
    return is_em, is_det


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Szybkie przyblizenie metryczne (equirectangular, blad <0.3% na dystansach miejskich)."""
    dlat = (lat2 - lat1) * 111_320.0
    dlon = (lon2 - lon1) * 111_320.0 * math.cos(math.radians(0.5 * (lat1 + lat2)))
    return math.hypot(dlat, dlon)


def bearing_rad(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    dlat = (lat2 - lat1) * 111_320.0
    dlon = (lon2 - lon1) * 111_320.0 * math.cos(math.radians(0.5 * (lat1 + lat2)))
    if abs(dlat) < 1e-6 and abs(dlon) < 1e-6:
        return 0.0
    return math.atan2(dlon, dlat)
