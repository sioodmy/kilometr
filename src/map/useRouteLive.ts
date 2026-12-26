import { useEffect, useState } from 'react';
import { getCity, type CityId } from '../cities';
import { shiftWarsawDate, warsawNow } from '../gtfs/geo';
import { loadLiveMapSchedule } from '../services/liveMapBoard';
import { buildLiveMapDelayCorridors } from '../services/liveMapDelays';
import { buildLiveMapDisruptions } from '../services/liveMapDisruptions';
import { liveTracker } from '../services/liveTracker';
import { matchVehicleToLeg } from '../services/liveVehicle';
import { fetchCityNews, loadNewsCache, type MpkNewsItem } from '../services/mpkNews';
import { getOnboardEstimate } from '../services/onboardGps';
import {
  resolveLiveVehicleRouteGeometry,
  straightGeometry,
  type Coord,
} from '../services/routeGeometry';
import { gtfsStore } from '../services/routing/store';
import type { Connection } from '../types/models';
import { approachingVehicle, approachStops, routeIncidents } from './routeLive';
import type { MapRoute, MapVehicle, RouteIncident } from './types';

export function useRouteLive(
  route: MapRoute | null,
  connection: Connection | null,
  geometry: Map<string, Coord[]>,
  city: CityId,
  enabled: boolean,
  tracked: boolean,
  preview = false,
) {
  const [vehicle, setVehicle] = useState<MapVehicle | null>(null);
  const [incidents, setIncidents] = useState<RouteIncident[]>([]);
  useEffect(() => {
    setVehicle(null);
    setIncidents([]);
    if (!enabled || !route || !connection) return;
    const legs = route.legs.filter((leg) => {
      const source = connection.legs.find((l) => l.id === leg.id);
      return (
        leg.mode !== 'walk' &&
        leg.line &&
        (!source?.cityId || source.cityId === city || leg.mode === 'train')
      );
    });
    if (!legs.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let preferred: string | null = null;
    let schedule: Awaited<ReturnType<typeof loadLiveMapSchedule>> = null;
    let news: MpkNewsItem[] = [];
    let lastTraffic = 0;
    const shapes = new Map<string, Coord[] | null>();
    let lastGeometry: (Coord[] | undefined)[] = [];
    let hadVehicles = false;
    function update() {
      if (signal.aborted || !route || !connection) return;
      const now = warsawNow();
      const date = connection.serviceDate?.replaceAll('-', '');
      const sameDay =
        !date ||
        date === now.dateStr ||
        (now.sec < 7 * 3600 &&
          date === shiftWarsawDate(now, -1).dateStr &&
          (connection.arrivalSec ?? connection.departureSec + connection.durationMin * 60) >=
            86400);
      const vehicles = liveTracker.snapshot();
      const hasVehicles = vehicles.length > 0;
      const changed = legs.some((leg, index) => geometry.get(leg.id) !== lastGeometry[index]);
      if (
        !preview &&
        (changed || hasVehicles !== hadVehicles || Date.now() - lastTraffic > 30_000)
      ) {
        lastTraffic = Date.now();
        lastGeometry = legs.map((leg) => geometry.get(leg.id));
        hadVehicles = hasVehicles;
        const delays =
          sameDay && schedule
            ? buildLiveMapDelayCorridors(vehicles, gtfsStore, schedule.dayIndex, city)
            : [];
        const alerts =
          sameDay && news.length
            ? buildLiveMapDisruptions(news, gtfsStore, schedule?.dayIndex)
            : [];
        setIncidents(routeIncidents(route, geometry, delays, alerts));
      }
      const onboard = tracked ? getOnboardEstimate() : null;
      if (onboard && Date.now() - onboard.fix.timestamp <= 60_000) {
        const leg = legs.find((item) => item.id === onboard.legId);
        if (leg && leg.mode !== 'walk' && leg.mode !== 'bike') {
          setVehicle({
            vehicleId: 'onboard',
            legId: leg.id,
            line: leg.badgeLine || leg.line || '',
            mode: leg.mode,
            color: leg.color,
            badgeBg: leg.badgeBg,
            badgeFg: leg.badgeFg,
            railAgency: leg.railAgency,
            lat: onboard.fix.lat,
            lon: onboard.fix.lon,
            heading: onboard.fix.heading ?? 0,
            delaySec: onboard.delaySec ?? null,
            updatedAt: onboard.fix.timestamp,
          });
          return;
        }
      }
      if (!sameDay) {
        setVehicle(null);
        return;
      }
      for (const leg of legs) {
        if (leg.mode === 'walk' || leg.mode === 'bike' || !leg.line) continue;
        const exact = leg.tripId && vehicles.find((v) => v.matchedTripId === leg.tripId);
        if (!preview && exact) {
          const source = connection.legs.find((l) => l.id === leg.id);
          const stops = source && approachStops(source, exact, gtfsStore, now.sec);
          if (stops) {
            const key = leg.id + ':' + stops.length;
            if (!shapes.has(key)) {
              shapes.set(key, null);
              void resolveLiveVehicleRouteGeometry({
                mode: leg.mode,
                tripId: leg.tripId,
                line: leg.line,
                color: leg.color,
                stops,
                signal,
              })
                .then((coords) => {
                  if (!signal.aborted && coords) {
                    shapes.set(key, coords);
                    update();
                  }
                })
                .catch(() => undefined);
            }
            const approaching = approachingVehicle(
              leg,
              exact,
              shapes.get(key) ?? stops.map((s) => [s.lat, s.lon]),
            );
            if (approaching) {
              preferred = exact.vehicleId;
              setVehicle(approaching);
              return;
            }
          }
        }
        const candidates = exact
          ? [exact]
          : vehicles.filter((v) => !leg.tripId || !v.matchedTripId);
        const match = matchVehicleToLeg(
          candidates,
          leg,
          geometry.get(leg.id) ?? leg.geometry ?? straightGeometry(leg),
          { nowSec: now.sec, preferVehicleId: preferred },
        );
        if (!match) continue;
        const v = match.vehicle;
        preferred = v.vehicleId;
        setVehicle({
          vehicleId: preferred,
          legId: leg.id,
          line: leg.badgeLine || leg.line,
          mode: leg.mode,
          color: leg.color,
          badgeBg: leg.badgeBg,
          badgeFg: leg.badgeFg,
          railAgency: leg.railAgency,
          lat: match.projectedLat ?? v.lat,
          lon: match.projectedLon ?? v.lon,
          heading: match.heading,
          delaySec: v.delaySec ?? match.delaySec,
          updatedAt: v.updatedAt,
          nextStopName: v.nextStopName,
          currentStopName: v.currentStopName,
        });
        return;
      }
      preferred = null;
      setVehicle(null);
    }

    liveTracker.acquire();
    if (!preview) void liveTracker.ensureFresh();
    const unsubscribe = liveTracker.subscribe(update);
    const timer = setInterval(update, 6000);
    update();
    function refreshContext() {
      void loadLiveMapSchedule()
        .then((value) => {
          schedule = value;
          lastTraffic = 0;
          update();
        })
        .catch(() => undefined);
      if (getCity(city).features.news) {
        void (async () => {
          if (!news.length) {
            news = (await loadNewsCache(city).catch(() => null)) ?? [];
            if (signal.aborted) return;
            lastTraffic = 0;
            update();
          }
          news = await fetchCityNews(signal);
          lastTraffic = 0;
          update();
        })().catch(() => undefined);
      }
    }
    if (!preview) refreshContext();
    const contextTimer = preview ? null : setInterval(refreshContext, 180_000);
    return () => {
      controller.abort();
      clearInterval(timer);
      if (contextTimer) clearInterval(contextTimer);
      unsubscribe();
      liveTracker.release();
    };
  }, [city, connection, enabled, geometry, preview, route, tracked]);
  return { vehicle, incidents };
}
