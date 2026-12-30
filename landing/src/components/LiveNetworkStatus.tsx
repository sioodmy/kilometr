import { useEffect, useState } from 'react';
import { CloudRain, Snowflake, Sun } from 'lucide-react';
import { useWebLocale } from '../i18n';
import { useReleaseCopy } from '../landingCopy';

const SUMMARY_URL = 'https://data.kilometr.app/telemetry/network-summary.json';
const FETCH_TIMEOUT_MS = 5000;

type WeatherCondition = 'dry' | 'rain' | 'snow' | 'freezing';

interface CitySummary {
  city: string;
  label: string;
  activeVehicles: number;
  avgDelaySec: number;
  weather: WeatherCondition | null;
  topHub: string | null;
}

interface CarrierSummary {
  agency: string;
  activeTrains: number | null;
  avgDelaySec: number;
}

interface NetworkSummary {
  updatedAtMs: number;
  activeCities: number;
  totalVehicles: number;
  totalTrains: number;
  totalAnomalies: number;
  cities: CitySummary[];
  railCarriers: CarrierSummary[];
}

// Lekka mapa nazw dla głównych miast, bez importowania pełnego src/cities.ts.
const CITY_LABELS: Record<string, string> = {
  wroclaw: 'Wrocław',
  krakow: 'Kraków',
  gzm: 'GZM',
  warszawa: 'Warszawa',
  poznan: 'Poznań',
  trojmiasto: 'Trójmiasto',
  lodz: 'Łódź',
  szczecin: 'Szczecin',
  kielce: 'Kielce',
  olsztyn: 'Olsztyn',
  bialystok: 'Białystok',
  opole: 'Opole',
  rzeszow: 'Rzeszów',
  lublin: 'Lublin',
  radom: 'Radom',
  bydgoszcz: 'Bydgoszcz',
  torun: 'Toruń',
  elblag: 'Elbląg',
  gorzow: 'Gorzów Wlkp.',
  czestochowa: 'Częstochowa',
  zielonagora: 'Zielona Góra',
  rybnik: 'Rybnik',
  slupsk: 'Słupsk',
  walbrzych: 'Wałbrzych',
  kalisz: 'Kalisz',
  siedlce: 'Siedlce',
  lomza: 'Łomża',
  bielskobiala: 'Bielsko-Biała',
  koszalin: 'Koszalin',
  plock: 'Płock',
  tarnow: 'Tarnów',
  legnica: 'Legnica',
  swinoujscie: 'Świnoujście',
  zakopane: 'Zakopane',
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function readNumber(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (isFiniteNumber(value)) return value;
  }
  return null;
}

function parseWeather(raw: unknown): WeatherCondition | null {
  const candidate =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object'
        ? (raw as Record<string, unknown>).condition
        : null;
  if (candidate === 'dry' || candidate === 'rain' || candidate === 'snow' || candidate === 'freezing') {
    return candidate;
  }
  return null;
}

function parseTopHub(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const first = raw[0];
  if (first && typeof first === 'object') {
    const name = (first as Record<string, unknown>).name;
    if (typeof name === 'string') {
      const trimmed = name.trim();
      return trimmed ? trimmed : null;
    }
  }
  return null;
}

function formatCityLabel(slug: string, explicitName: unknown): string {
  if (typeof explicitName === 'string' && explicitName.trim()) return explicitName.trim();
  const mapped = CITY_LABELS[slug.toLowerCase()];
  if (mapped) return mapped;
  return slug ? slug[0].toUpperCase() + slug.slice(1) : slug;
}

function parseSummary(raw: unknown): NetworkSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;

  const activeCities = readNumber(data, 'activeCities');
  if (activeCities === null || activeCities <= 0) return null;

  const updatedAtMs = readNumber(data, 'updatedAtMs') ?? 0;
  const totalVehicles = readNumber(data, 'totalVehicles') ?? 0;
  const totalTrains = readNumber(data, 'totalTrains') ?? 0;
  const totalAnomalies = readNumber(data, 'totalAnomalies') ?? 0;

  const rawCities = Array.isArray(data.cities) ? data.cities : [];
  const cities: CitySummary[] = [];
  for (const item of rawCities) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const city = typeof rec.city === 'string' ? rec.city.trim() : '';
    if (!city) continue;
    const vehicles = readNumber(rec, 'activeVehicles') ?? 0;
    const avgDelaySec = readNumber(rec, 'avgDelaySec') ?? 0;
    cities.push({
      city,
      label: formatCityLabel(city, rec.name),
      activeVehicles: Math.max(0, Math.round(vehicles)),
      avgDelaySec: Math.max(0, Math.round(avgDelaySec)),
      weather: parseWeather(rec.weather),
      topHub: parseTopHub(rec.topHubs),
    });
  }

  const rawCarriers = Array.isArray(data.railCarriers) ? data.railCarriers : [];
  const railCarriers: CarrierSummary[] = [];
  for (const item of rawCarriers) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const agency = typeof rec.agency === 'string' ? rec.agency.trim() : '';
    const avgDelaySec = readNumber(rec, 'avgDelaySec');
    if (!agency || avgDelaySec === null || avgDelaySec <= 0) continue;
    const trains = readNumber(rec, 'activeTrains');
    railCarriers.push({
      agency,
      activeTrains: trains !== null && trains >= 0 ? Math.round(trains) : null,
      avgDelaySec: Math.round(avgDelaySec),
    });
  }

  return {
    updatedAtMs,
    activeCities: Math.round(activeCities),
    totalVehicles: Math.max(0, Math.round(totalVehicles)),
    totalTrains: Math.max(0, Math.round(totalTrains)),
    totalAnomalies: Math.max(0, Math.round(totalAnomalies)),
    cities,
    railCarriers,
  };
}

function formatDelay(sec: number, onTimeLabel: string): string {
  if (sec < 30) return onTimeLabel;
  const minutes = Math.max(1, Math.round(sec / 60));
  return `+${minutes} min`;
}

function WeatherTag({
  condition,
  labels,
}: {
  condition: WeatherCondition;
  labels: { dry: string; rain: string; snow: string; freezing: string };
}) {
  const Icon =
    condition === 'rain' ? CloudRain : condition === 'snow' || condition === 'freezing' ? Snowflake : Sun;
  return (
    <span className="net-weather">
      <Icon size={13} aria-hidden="true" />
      <span>{labels[condition]}</span>
    </span>
  );
}

export function LiveNetworkStatus({
  onAvailabilityChange,
}: {
  onAvailabilityChange?: (available: boolean) => void;
}) {
  const locale = useWebLocale();
  const copy = useReleaseCopy(locale).networkStatus;
  const [summary, setSummary] = useState<NetworkSummary | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    fetch(SUMMARY_URL, {
      signal: controller.signal,
      cache: 'no-cache',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: unknown) => {
        if (!active) return;
        const parsed = parseSummary(json);
        setSummary(parsed);
        onAvailabilityChange?.(parsed !== null);
      })
      .catch(() => {
        if (!active) return;
        setSummary(null);
        onAvailabilityChange?.(false);
      })
      .finally(() => {
        window.clearTimeout(timer);
      });

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [onAvailabilityChange]);

  if (!summary) return null;

  const numberFmt = new Intl.NumberFormat(locale);
  const updatedTime =
    summary.updatedAtMs > 0
      ? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(
          new Date(summary.updatedAtMs),
        )
      : null;

  return (
    <section id="status" className="network-status section-shell" aria-labelledby="network-status-title">
      <div className="net-header">
        <h2 id="network-status-title" className="net-title">
          {copy.title}
        </h2>
        {updatedTime && <p className="net-updated">{copy.updatedAt(updatedTime)}</p>}
      </div>

      <dl className="net-metrics">
        <div className="net-metric">
          <dt>{copy.metrics.vehicles}</dt>
          <dd>{numberFmt.format(summary.totalVehicles)}</dd>
        </div>
        <div className="net-metric">
          <dt>{copy.metrics.trains}</dt>
          <dd>{numberFmt.format(summary.totalTrains)}</dd>
        </div>
        <div className="net-metric">
          <dt>{copy.metrics.cities}</dt>
          <dd>{numberFmt.format(summary.activeCities)}</dd>
        </div>
        <div className="net-metric">
          <dt>{copy.metrics.congestions}</dt>
          <dd>{numberFmt.format(summary.totalAnomalies)}</dd>
        </div>
      </dl>

      {summary.cities.length > 0 && (
        <ul className="net-cities">
          {summary.cities.map((city) => (
            <li key={city.city} className="net-city-row">
              <div className="net-city-main">
                <span className="net-city-name">{city.label}</span>
                {city.weather && <WeatherTag condition={city.weather} labels={copy.weather} />}
              </div>
              <div className="net-city-stats">
                <span>
                  {numberFmt.format(city.activeVehicles)} {copy.city.vehicles}
                </span>
                <span
                  className={city.avgDelaySec >= 180 ? 'net-delay is-delayed' : 'net-delay'}
                  aria-label={copy.city.avgDelay}
                >
                  {formatDelay(city.avgDelaySec, copy.city.onTime)}
                </span>
              </div>
              {city.topHub && (
                <p className="net-city-hub">
                  {copy.city.topHub}: {city.topHub}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}

      {summary.railCarriers.length > 0 && (
        <div className="net-rail">
          <h3 className="net-rail-title">{copy.railTitle}</h3>
          <ul className="net-rail-list">
            {summary.railCarriers.map((carrier) => (
              <li key={carrier.agency} className="net-rail-item">
                <span className="net-rail-agency">{carrier.agency}</span>
                <span className="net-delay">
                  {formatDelay(carrier.avgDelaySec, copy.city.onTime)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
