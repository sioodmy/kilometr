import type { ShareStrings } from '../i18n/share/pl';
import { getLocaleSync } from '../i18n/locale';
import { resolveLineBadgeIdentity } from '../services/lineIdentity';
import { resolveRailStrokeColor } from '../theme/colorContrast';
import { scheme } from '../theme/scheme';
import { formatShareTime, transferCount, type SharedConnection, type SharedLeg } from './connection';

interface TransitStep {
  leg: SharedLeg;
  railColor: string;
  durationMin: number;
  platformText: string;
  transferAfter?: {
    waitMin: number;
    walkM?: number;
    stopName: string;
    departTime: string;
    arriveTime: string;
    nextPlatformText: string;
  };
}

const shareDateFormatters = new Map<string, Intl.DateTimeFormat>();
function formatShareCardDate(isoDate: string, locale: string): string {
  let formatter = shareDateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
    shareDateFormatters.set(locale, formatter);
  }
  return formatter.format(new Date(`${isoDate}T12:00:00Z`));
}

export function journeyCardModel(journey: SharedConnection, s: ShareStrings) {
  const date = formatShareCardDate(journey.date, getLocaleSync());

  const arrivalDay = Math.floor(journey.arrival / 1440);
  const totalMin = Math.max(1, journey.arrival - journey.departure);
  const transitLegs = journey.legs.filter((leg) => leg.mode !== 'walk');
  const allWalk = transitLegs.length === 0;
  const transfersLabel = allWalk ? s.walk : s.transfers(transferCount(journey));

  // Wyciągamy opcjonalne dojście na początku i na końcu, żeby mini-oś pozostała zwięzła.
  const firstLeg = journey.legs[0];
  const lastLeg = journey.legs[journey.legs.length - 1];
  const leadingWalk =
    !allWalk && firstLeg?.mode === 'walk' && ((firstLeg.walk ?? 0) >= 40 || firstLeg.arrival - firstLeg.departure >= 2)
      ? firstLeg
      : null;
  const trailingWalk =
    !allWalk &&
    journey.legs.length > 1 &&
    lastLeg?.mode === 'walk' &&
    ((lastLeg.walk ?? 0) >= 40 || lastLeg.arrival - lastLeg.departure >= 2)
      ? lastLeg
      : null;

  // Budujemy zwartą sekwencję odcinków tranzytowych z łącznikami przesiadek.
  const steps: TransitStep[] = [];
  for (let i = 0; i < journey.legs.length; i++) {
    const leg = journey.legs[i];
    if (leg.mode === 'walk') continue;

    const badgeBg = resolveLineBadgeIdentity({
      mode: leg.mode,
      line: leg.line,
      compact: true,
      cityId: journey.city,
    }).bg;
    const railColor = resolveRailStrokeColor(badgeBg, scheme.surfaceContainerLow);

    // Szukamy kolejnego odcinka tranzytowego (z ewentualnym odcinkiem pieszym pomiędzy).
    let nextTransitIdx = -1;
    let walkBetweenM = 0;
    for (let j = i + 1; j < journey.legs.length; j++) {
      if (journey.legs[j].mode === 'walk') {
        walkBetweenM += journey.legs[j].walk ?? 0;
      } else {
        nextTransitIdx = j;
        break;
      }
    }

    const nextLeg = nextTransitIdx >= 0 ? journey.legs[nextTransitIdx] : null;
    const transferAfter = nextLeg
      ? {
          waitMin: Math.max(0, nextLeg.departure - leg.arrival),
          walkM: walkBetweenM > 0 ? walkBetweenM : undefined,
          stopName: leg.to === nextLeg.from ? leg.to : `${leg.to} \u2192 ${nextLeg.from}`,
          arriveTime: formatShareTime(leg.arrival),
          departTime: formatShareTime(nextLeg.departure),
          nextPlatformText: s.platformLabel(nextLeg.platform, nextLeg.track),
        }
      : undefined;

    steps.push({
      leg,
      railColor,
      durationMin: Math.max(1, leg.arrival - leg.departure),
      platformText: s.platformLabel(leg.platform, leg.track),
      transferAfter,
    });
  }

  const showDetailedSteps = !allWalk && steps.length <= 3;
  const totalWalkM = journey.legs.reduce(
    (sum, leg) => sum + (leg.mode === 'walk' ? (leg.walk ?? 0) : 0),
    0,
  );

  return { date, arrivalDay, totalMin, transitLegs, allWalk, transfersLabel, leadingWalk, trailingWalk,
    steps, showDetailedSteps, totalWalkM };
}
