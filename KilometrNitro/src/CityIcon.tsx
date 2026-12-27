import { Image } from 'nitro-ui-renderer';
import type { CityId } from '../../src/cities';
import { Icon } from './icons';
import bialystok from './assets/cities/bialystok.svg';
import bielskobiala from './assets/cities/bielskobiala.svg';
import bydgoszcz from './assets/cities/bydgoszcz.svg';
import czestochowa from './assets/cities/czestochowa.svg';
import gzm from './assets/cities/gzm.svg';
import kielce from './assets/cities/kielce.svg';
import krakow from './assets/cities/krakow.svg';
import lodz from './assets/cities/lodz.svg';
import lublin from './assets/cities/lublin.svg';
import olsztyn from './assets/cities/olsztyn.svg';
import opole from './assets/cities/opole.svg';
import poznan from './assets/cities/poznan.svg';
import radom from './assets/cities/radom.svg';
import rzeszow from './assets/cities/rzeszow.svg';
import szczecin from './assets/cities/szczecin.svg';
import torun from './assets/cities/torun.svg';
import trojmiasto from './assets/cities/trojmiasto.svg';
import warszawa from './assets/cities/warszawa.svg';
import wroclaw from './assets/cities/wroclaw.svg';
import zielonagora from './assets/cities/zielonagora.svg';

const cityIcons: Partial<Record<CityId, typeof warszawa>> = {
  bialystok, bielskobiala, bydgoszcz, czestochowa, gzm, kielce, krakow, lodz, lublin, olsztyn,
  opole, poznan, radom, rzeszow, szczecin, torun, trojmiasto, warszawa, wroclaw, zielonagora,
};

export function CityIcon({ cityId, color, size = 24 }: { cityId: CityId; color: string; size?: number }) {
  const image = cityIcons[cityId];
  return image === undefined
    ? <Icon name="location-city" size={size} color={color} />
    : <Image image={image} layout={{ width: size, height: size, flexShrink: 0 }} style={{ tintColor: color }} />;
}
