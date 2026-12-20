import { getCity, type CityId } from './cities';
import type { Strings } from './i18n/locale';

const HTTP_ONLY_HOSTS = new Set([
  'zkgkm-olkusz.pl',
  'zkm.ilawa.pl',
  'zakopane.pl',
  'mzk.nysa.pl',
  'mpk.zdunskawola.pl',
  'mzk.starogard.pl',
  'pkm.czechowice-dziedzice.pl',
]);

export type DataSource = {
  name: string;
  url: string;
  hint: string;
  a11y: string;
};

function source(strings: Strings, name: string, host: string, hint: string, label = name): DataSource {
  const protocol = HTTP_ONLY_HOSTS.has(host) ? 'http' : 'https';
  return { name, url: `${protocol}://${host}`, hint, a11y: strings.dataSources.openA11y(label) };
}

export function cityDataSource(s: Strings, cityId: CityId, labeled = false): DataSource {
  const operator = s.city.operator(cityId);
  const city = s.city.name(cityId);
  return source(
    s,
    labeled ? s.dataSources.citySourceTitle(operator) : city,
    s.city.portal(cityId),
    labeled ? s.dataSources.citySourceHint : operator,
    labeled ? operator : city,
  );
}

export function getDataSourceSections(s: Strings, cityId: CityId) {
  const d = s.dataSources;
  const city = getCity(cityId);
  const live = [source(s, d.zbiorkomName, 'zbiorkom.live', d.zbiorkomHint)];
  if (city.kpPrefix && city.features.live) {
    live.push(source(s, d.kpName, `${city.kpPrefix}.kiedyprzyjedzie.pl`, d.kpHint));
  }
  if (city.features.directBusPosition) {
    live.push(source(s, d.mpkName, 'mpk.wroc.pl', d.mpkHint));
  }
  return [
    { key: 'city', title: d.citySection, sources: [cityDataSource(s, cityId, true)] },
    {
      key: 'rail',
      title: d.railSection,
      sources: [
        source(s, d.plkName, 'portalpasazera.pl', d.plkHint),
        source(s, d.icName, 'www.intercity.pl', d.icHint),
      ],
    },
    { key: 'live', title: d.liveSection, sources: live },
    {
      key: 'map',
      title: d.mapSection,
      sources: [
        source(s, d.osmName, 'www.openstreetmap.org/copyright', d.osmHint),
        source(s, d.ofmName, 'openfreemap.org', d.ofmHint),
        source(s, d.overtureName, 'overturemaps.org', d.overtureHint),
        source(s, d.cwohName, 'turystyka.gov.pl', d.cwohHint),
      ],
    },
  ];
}
