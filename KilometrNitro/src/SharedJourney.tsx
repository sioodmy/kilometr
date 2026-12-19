import { JourneyLinks } from 'app-journeylinks';
import { Text } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import { buildShareUrl, createSharedConnection, shareMessage } from '../../src/sharing/connection';
import { useSharedJourney } from '../../src/sharing/useSharedJourney';
import type { CityId } from '../../src/cities';
import type { Connection } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { type } from '../../src/theme/material';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { Action, IconButton, Page } from './layout';
import { useStrings } from './locale';

export function ShareTrip({ connection, city, iconOnly = false }: { connection: Connection; city: CityId; iconOnly?: boolean }) {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const share = () => {
    const journey = createSharedConnection(connection, city);
    const url = buildShareUrl(journey, getLocaleSync());
    void JourneyLinks.share(`${shareMessage(journey, s.share)}\n${url}`).catch(() => {
      nav.navigate('LinkError', { title: s.share.share, message: s.share.invalidBody });
    });
  };
  return iconOnly ? <IconButton icon="share" label={s.share.title} onPress={share} />
    : <Action icon="share" title={s.share.share} onPress={share} />;
}

export function SharedJourney() {
  const { params } = useKilometrRoute<'Shared'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const { journey, connection, loading, failed, retry } = useSharedJourney(params.token);
  if (!journey || !connection) {
    return (
      <Page>
        <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.share.invalidTitle}</Text>
        <Text color={scheme.onSurfaceVariant}>{s.share.invalidBody}</Text>
      </Page>
    );
  }
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
        {`${journey.from} → ${journey.to}`}
      </Text>
      <Text color={scheme.onSurfaceVariant}>{journey.date}</Text>
      <Action title={`${connection.departAt} → ${connection.arriveAt}`} detail={s.routeDetails.title}
        onPress={() => nav.push('Connection', { connection })} />
      <Action title={s.share.fullscreenMap} onPress={() => nav.push('TripMap', { connection })} />
      {loading && <Text color={scheme.onSurfaceVariant}>{s.share.loading}</Text>}
      {failed && <Action title={s.share.retry} detail={s.share.stopsUnavailable} onPress={retry} />}
      <ShareTrip connection={connection} city={journey.city} />
    </Page>
  );
}
