import {
  createContext,
  useContext,
  type RefObject,
} from 'react';
import { View } from 'react-native';
import { type SharedValue } from 'react-native-reanimated';
import type { Connection } from '../types/models';
import type { ConnectionGroupOption } from '../services/routing/connectionGroups';
import {
  type CardSurfaceVariant,
  type TransitionRect,
} from './routeCardTransitionMath';

export interface CardTransitionSource {
  connectionId: string;
  normalizedId: string;
  /** ID karty na liście, do której wraca animacja (różne od connectionId przy wejściu z subopcji). */
  cardConnectionId?: string;
  cardNormalizedId?: string;
  alternatives?: ConnectionGroupOption[];
  connection: Connection;
  cardRect: TransitionRect;
  stripRect: TransitionRect | null;
  variant: CardSurfaceVariant;
  dimmed: boolean;
  capturedAt: number;
}

interface RegisteredCardHandle {
  viewRef: RefObject<View | null>;
  getStripLocalRect: () => TransitionRect | null;
  getVariant: () => CardSurfaceVariant;
  getDimmed: () => boolean;
}

interface MeasuredCardGeometry {
  cardRect: TransitionRect;
  stripRect: TransitionRect | null;
  variant: CardSurfaceVariant;
  dimmed: boolean;
}

interface RouteCardTransitionContextValue {
  /** ID karty ukrytej na liście na czas rozciągnięcia (współdzielone na wątku UI bez re-renderu FlatList). */
  hiddenCardId: SharedValue<string>;
  registerCard: (connectionId: string, handle: RegisteredCardHandle) => () => void;
  measureCard: (connectionId: string) => Promise<MeasuredCardGeometry | null>;
  prepareTransition: (source: CardTransitionSource) => void;
  consumeTransition: (normalizedId: string) => CardTransitionSource | null;
  getContainerSize: () => { width: number; height: number };
}

const RouteCardTransitionContext = createContext<RouteCardTransitionContextValue | null>(null);

export function useRouteCardTransition(): RouteCardTransitionContextValue | null {
  return useContext(RouteCardTransitionContext);
}
