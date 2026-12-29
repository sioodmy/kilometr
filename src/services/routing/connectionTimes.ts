import { secondsToTimeString, timeStringToSeconds, warsawNow } from '../../gtfs/geo';
import { sharedJourneySeconds, sharedTimeMs } from '../../sharing/progress';
import type { Connection, DelayConfidence, Leg } from '../../types/models';
import { getActiveCityIdSync } from '../cityStore';
import { getCachedRailLiveDelay, getCachedRailTypicalDelay } from '../delayTelemetry';
import { toAbsoluteMs } from '../notifications/format';
import { predictDelaySec } from './delays';

export interface RefreshDelayMeta {
  typicalDelays?: ReadonlyMap<string, number>;
  p90Delays?: ReadonlyMap<string, number>;
  transferBuffers?: ReadonlyMap<string, number>;
}

const DAY = 86400;
const DAY_MS = DAY * 1000;

function alignClock(seconds: number, anchor: number): number {
  return seconds + Math.round((anchor - seconds) / DAY) * DAY;
}

/** Pierwszy pojazd, bez czasu dojscia. Kotwica zachowuje date po polnocy. */
export function boardingDepartureSec(connection: Connection): number {
  if (connection.boarded) return connection.departureSec;
  let cursor = connection.departureSec;
  for (const leg of connection.legs) {
    const departure = alignClock(timeStringToSeconds(leg.departAt), cursor);
    if (leg.mode !== 'walk')
      return leg.scheduledDepartureSec != null && leg.delaySec != null
        ? leg.scheduledDepartureSec + leg.delaySec
        : departure;
    let arrival = alignClock(timeStringToSeconds(leg.arriveAt), departure);
    if (arrival < departure) arrival += DAY;
    cursor = arrival;
  }
  return connection.departureSec;
}

/**
 * Planowy odjazd pierwszego pojazdu, bez prognozy live. Klucz kolejności listy:
 * opóźnienie zmienia godziny w karcie, ale nie przesuwa jej w rankingu.
 */
export function scheduledBoardingDepartureSec(connection: Connection): number {
  if (connection.boarded) return connection.departureSec;
  let cursor = connection.departureSec;
  for (const leg of connection.legs) {
    const departure = alignClock(timeStringToSeconds(leg.departAt), cursor);
    if (leg.mode !== 'walk') {
      if (leg.scheduledDepartureSec != null) return leg.scheduledDepartureSec;
      return departure - (leg.delaySec ?? 0);
    }
    let arrival = alignClock(timeStringToSeconds(leg.arriveAt), departure);
    if (arrival < departure) arrival += DAY;
    cursor = arrival;
  }
  return connection.departureSec;
}

export function boardingDepartureMs(connection: Connection, now = new Date()): number {
  const seconds = boardingDepartureSec(connection);
  const firstVehicle = connection.legs.find((leg) => leg.mode !== 'walk');
  const anchor = connection.boarded
    ? connection.departureSec
    : firstVehicle?.scheduledDepartureSec != null
      ? connection.departureSec - (firstVehicle.delaySec ?? 0)
      : connection.departureSec;
  return connection.serviceDate
    ? sharedTimeMs(connection.serviceDate, seconds)
    : toAbsoluteMs(anchor, now) + (seconds - anchor) * 1000;
}

/**
 * Przesuwa odjazd, przyjazd i rozklad odcinkow o cale doby, zeby plan trzymal
 * sie zapisanego absolutnego odjazdu. Po polnocy `departureSec` 24:xx wskazuje
 * jutro, wiec bez tego sledzony kurs skakal o dobe.
 */
export function anchorConnectionToPlan(
  connection: Connection,
  plannedDepartureMs: number,
  now = new Date(),
): Connection {
  if (connection.serviceDate) return connection;
  const shift =
    Math.round((plannedDepartureMs - toAbsoluteMs(connection.departureSec, now)) / DAY_MS) * DAY;
  if (shift === 0) return connection;
  return { ...connection,
    departureSec: connection.departureSec + shift,
    arrivalSec: connection.arrivalSec == null ? undefined : connection.arrivalSec + shift,
    legs: connection.legs.map((leg) =>
      leg.scheduledDepartureSec == null && leg.scheduledArrivalSec == null
        ? leg
        : {
            ...leg,
            scheduledDepartureSec:
              leg.scheduledDepartureSec == null ? undefined : leg.scheduledDepartureSec + shift,
            scheduledArrivalSec:
              leg.scheduledArrivalSec == null ? undefined : leg.scheduledArrivalSec + shift,
          },
    ),
  };
}

/** Starsze plany odzyskuja rozklad wylacznie z zapisanych przystankow GTFS. */
export function scheduledLegTimes(leg: Leg, anchor: number) {
  const departure =
    leg.scheduledDepartureSec ??
    leg.intermediateStops?.find((stop) => stop.stopId === leg.fromStopId)?.departSec;
  const arrival =
    leg.scheduledArrivalSec ??
    leg.intermediateStops?.findLast((stop) => stop.stopId === leg.toStopId)?.arriveSec;
  return {
    departure: departure == null ? undefined : alignClock(departure, anchor),
    arrival: arrival == null ? undefined : alignClock(arrival, anchor),
  };
}

/**
 * Czas trwania odcinka w minutach na podstawie godzin odjazdu i przyjazdu.
 * Obsluguje przejscie przez polnoc oraz fallback do sekund rozkladowych
 * lub szacunku z liczby przystankow.
 */
export function legDurationMin(
  leg: Pick<Leg, 'departAt' | 'arriveAt'> &
    Partial<Pick<Leg, 'scheduledDepartureSec' | 'scheduledArrivalSec' | 'stopsCount'>>,
): number {
  if (leg.departAt && leg.arriveAt) {
    const dep = timeStringToSeconds(leg.departAt);
    let arr = timeStringToSeconds(leg.arriveAt);
    if (Number.isFinite(dep) && Number.isFinite(arr)) {
      if (arr < dep) arr += DAY;
      return Math.max(1, Math.round((arr - dep) / 60));
    }
  }
  if (leg.scheduledDepartureSec != null && leg.scheduledArrivalSec != null) {
    let diff = leg.scheduledArrivalSec - leg.scheduledDepartureSec;
    if (diff < 0) diff += DAY;
    return Math.max(1, Math.round(diff / 60));
  }
  return Math.max(1, (leg.stopsCount || 1) * 2);
}

/**
 * Przelicza godziny od rozkladu, wiec kolejne odswiezenia nie sumuja opoznien.
 * `arrivalDelays` niesie prognoze przyjazdu na stacje docelowa (feed PKP),
 * osobno od opoznienia odjazdu, bo pociag zbiera je po drodze.
 */
export function refreshConnectionTimes(
  connection: Connection,
  tripDelays: ReadonlyMap<string, number>,
  now = new Date(),
  confidence: ReadonlyMap<string, DelayConfidence> = new Map(),
  arrivalDelays: ReadonlyMap<string, number> = new Map(),
  meta?: RefreshDelayMeta,
): Connection {
  const firstVehicle = connection.legs.find((leg) => leg.mode !== 'walk');
  if (!firstVehicle) return connection;
  if (connection.departureSec - (firstVehicle.delaySec ?? 0) >= DAY + 5 * 3600 && !connection.serviceDate)
    return connection;
  const elapsed = connection.serviceDate
    ? sharedJourneySeconds(connection.serviceDate, now)
    : undefined;
  const nowSec =
    elapsed ??
    alignClock(
      warsawNow(now).sec,
      connection.departureSec,
    );
  const sameDay = elapsed == null || Math.abs(elapsed - boardingDepartureSec(connection)) < DAY / 2;
  const currentCity = getActiveCityIdSync();
  let cursor = connection.departureSec;
  let carriedShift = 0;
  let firstShift: number | undefined;
  let lastShift = 0;
  let maxDelayMin = 0;
  const shifts: number[] = [];
  const legs = connection.legs.map((leg) => {
    const oldDeparture = alignClock(timeStringToSeconds(leg.departAt), cursor);
    let oldArrival = alignClock(timeStringToSeconds(leg.arriveAt), oldDeparture);
    if (oldArrival < oldDeparture) oldArrival += DAY;
    cursor = oldArrival;
    if (leg.mode === 'walk') {
      shifts.push(carriedShift);
      return leg;
    }
    const times = scheduledLegTimes(leg, oldDeparture);
    const liveAllowed = sameDay && (!leg.cityId || leg.cityId === currentCity);
    let measured = liveAllowed && leg.tripId ? tripDelays.get(leg.tripId) : undefined;
    let hasDelay = measured != null && Number.isFinite(measured);
    let measuredArrival =
      liveAllowed && leg.tripId ? (arrivalDelays.get(leg.tripId) ?? measured) : undefined;
    let hasArrivalDelay = measuredArrival != null && Number.isFinite(measuredArrival);
    let delayConfidence: DelayConfidence = liveAllowed
      ? (confidence.get(leg.tripId ?? '') ?? (hasDelay ? 'live' : 'scheduled'))
      : 'scheduled';

    // Profil historyczny nigdy nie przesuwa rozkładowego odjazdu ani przyjazdu.
    if (delayConfidence === 'historical') {
      measured = undefined;
      hasDelay = false;
      measuredArrival = undefined;
      hasArrivalDelay = false;
    }

    let typicalDelaySec =
      meta?.typicalDelays !== undefined
        ? liveAllowed && leg.tripId
          ? meta.typicalDelays.get(leg.tripId)
          : undefined
        : leg.typicalDelaySec;
    let p90DelaySec =
      meta?.p90Delays !== undefined
        ? liveAllowed && leg.tripId
          ? meta.p90Delays.get(leg.tripId)
          : undefined
        : leg.p90DelaySec;
    const recommendedTransferBufferSec =
      meta?.transferBuffers !== undefined
        ? liveAllowed && leg.tripId
          ? meta.transferBuffers.get(leg.tripId)
          : undefined
        : leg.recommendedTransferBufferSec;
    let cancelled = leg.cancelled;

    if (leg.mode === 'train' && !hasDelay && delayConfidence !== 'live') {
      const railLive = sameDay
        ? getCachedRailLiveDelay(leg.railAgency, leg.trainNumber ?? leg.line, now.getTime())
        : null;
      if (railLive) {
        if (Number.isFinite(railLive.delaySec)) {
          measured = railLive.delaySec;
          hasDelay = true;
          measuredArrival = railLive.delaySec;
          hasArrivalDelay = true;
          delayConfidence = 'estimated';
        }
        if (railLive.cancelled) {
          cancelled = true;
        }
        if (
          typicalDelaySec === undefined &&
          typeof railLive.typicalDelaySec === 'number' &&
          railLive.typicalDelaySec >= 120
        ) {
          typicalDelaySec = Math.round(railLive.typicalDelaySec);
        }
      } else {
        const railTypical = getCachedRailTypicalDelay(
          leg.railAgency,
          leg.trainNumber ?? leg.line,
          connection.serviceDate,
          times.departure ?? leg.scheduledDepartureSec,
        );
        if (railTypical && railTypical.sampleCount >= 5 && railTypical.typicalDelaySec >= 120) {
          typicalDelaySec = railTypical.typicalDelaySec;
          p90DelaySec = railTypical.p90DelaySec;
          if (delayConfidence === 'scheduled') {
            delayConfidence = 'historical';
          }
        }
      }
    }

    const live = hasDelay && delayConfidence === 'live';
    const delaySec =
      hasDelay && measured !== undefined && times.departure != null
        ? predictDelaySec(measured, times.departure - (nowSec - measured), 'board', leg.mode)
        : hasDelay && measured !== undefined
          ? measured
          : 0;
    const arrivalDelaySec =
      hasArrivalDelay && measuredArrival !== undefined && times.arrival != null
        ? predictDelaySec(
            measuredArrival,
            times.arrival - (nowSec - measuredArrival),
            'arrive',
            leg.mode,
          )
        : hasArrivalDelay && measuredArrival !== undefined
          ? measuredArrival
          : 0;
    const delayMin = Math.round(delaySec / 60);
    if (Math.abs(delayMin) > Math.abs(maxDelayMin)) maxDelayMin = delayMin;
    const arrivalDelayMin = Math.round(arrivalDelaySec / 60);
    if (Math.abs(arrivalDelayMin) > Math.abs(maxDelayMin)) maxDelayMin = arrivalDelayMin;
    const oldDelay = leg.delaySec ?? (times.departure == null ? 0 : oldDeparture - times.departure);
    const oldArrivalDelay =
      leg.arrivalDelaySec ?? (times.arrival == null ? 0 : oldArrival - times.arrival);
    const shift = times.departure == null ? 0 : delaySec - oldDelay;
    const arrivalShift = times.arrival == null ? 0 : arrivalDelaySec - oldArrivalDelay;
    carriedShift = arrivalShift;
    firstShift ??= shift;
    lastShift = arrivalShift;
    shifts.push(shift);
    const departAt =
      times.departure == null ? leg.departAt : secondsToTimeString(times.departure + delaySec);
    const arriveAt =
      times.arrival == null ? leg.arriveAt : secondsToTimeString(times.arrival + arrivalDelaySec);
    if (
      leg.live === live &&
      leg.delayConfidence === delayConfidence &&
      leg.delaySec === delaySec &&
      leg.arrivalDelaySec === arrivalDelaySec &&
      leg.departAt === departAt &&
      leg.arriveAt === arriveAt &&
      leg.scheduledDepartureSec === times.departure &&
      leg.scheduledArrivalSec === times.arrival &&
      leg.typicalDelaySec === typicalDelaySec &&
      leg.p90DelaySec === p90DelaySec &&
      leg.recommendedTransferBufferSec === recommendedTransferBufferSec &&
      leg.cancelled === cancelled
    )
      return leg;
    const nextLeg: Leg = {
      ...leg,
      live,
      delayConfidence,
      delaySec,
      arrivalDelaySec,
      scheduledDepartureSec: times.departure,
      scheduledArrivalSec: times.arrival,
      departAt,
      arriveAt,
    };
    if (typicalDelaySec !== undefined) nextLeg.typicalDelaySec = typicalDelaySec;
    else delete nextLeg.typicalDelaySec;
    if (p90DelaySec !== undefined) nextLeg.p90DelaySec = p90DelaySec;
    else delete nextLeg.p90DelaySec;
    if (recommendedTransferBufferSec !== undefined) {
      nextLeg.recommendedTransferBufferSec = recommendedTransferBufferSec;
    } else {
      delete nextLeg.recommendedTransferBufferSec;
    }
    if (cancelled !== undefined) nextLeg.cancelled = cancelled;
    else delete nextLeg.cancelled;
    return nextLeg;
  });
  const firstTransitIndex = legs.findIndex((leg) => leg.mode !== 'walk');
  const shiftedLegs = legs.map((leg, index) => {
    if (leg.mode !== 'walk') return leg;
    const shift = index < firstTransitIndex ? (firstShift ?? 0) : shifts[index];
    if (shift === 0) return leg;
    const departure =
      leg.scheduledDepartureSec ??
      (index === 0
        ? connection.departureSec
        : alignClock(timeStringToSeconds(leg.departAt), connection.departureSec));
    const arrival =
      leg.scheduledArrivalSec ??
      (index === legs.length - 1 && connection.arrivalSec != null
        ? connection.arrivalSec
        : alignClock(timeStringToSeconds(leg.arriveAt), departure));
    const delaySec = (leg.delaySec ?? 0) + shift;
    const arrivalDelaySec = (leg.arrivalDelaySec ?? 0) + shift;
    return {
      ...leg,
      scheduledDepartureSec: departure,
      scheduledArrivalSec: arrival,
      delaySec,
      arrivalDelaySec,
      departAt: secondsToTimeString(departure + delaySec),
      arriveAt: secondsToTimeString(arrival + arrivalDelaySec),
    };
  });
  const live = shiftedLegs.some((leg) => leg.live);
  if (
    shiftedLegs.every((leg, index) => leg === connection.legs[index]) &&
    connection.live === live &&
    connection.delayMin === maxDelayMin
  )
    return connection;
  const departureSec = connection.boarded ? connection.departureSec : connection.departureSec + (firstShift ?? 0);
  const arrivalSec =
    (connection.arrivalSec ?? connection.departureSec + connection.durationMin * 60) + lastShift;
  return {
    ...connection,
    legs: shiftedLegs,
    live,
    delayMin: maxDelayMin,
    departureSec,
    arrivalSec,
    departAt: connection.boarded ? connection.departAt : secondsToTimeString(departureSec),
    arriveAt: secondsToTimeString(arrivalSec),
    departInMin: connection.boarded ? 0 : connection.departInMin + Math.round((firstShift ?? 0) / 60),
    durationMin: Math.max(1, Math.round((arrivalSec - departureSec) / 60)),
  };
}
