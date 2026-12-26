import type { TransitMap } from 'app-transitmap';
import { registerView, viewPropsSetters, type SharedViewProps } from 'nitro-ui-renderer';

type MapHostProps = SharedViewProps & {
  map: TransitMap;
  onMessage: (message: string) => void;
};

declare module 'nitro-ui-renderer' {
  interface ViewDefinitionMap {
    KilometrMap: { view: TransitMap; props: MapHostProps };
  }
}

export const MapHost = registerView('KilometrMap', ({ map }) => map, {
  ...viewPropsSetters,
  onMessage: (map, listener) => {
    map.onMessage = listener;
  },
});
