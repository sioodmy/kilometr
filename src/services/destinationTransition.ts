import type { View } from 'react-native';
import type { TransitionRect } from '../components/routeCardTransitionMath';

let pending: { title: string; rect: TransitionRect; at: number } | null = null;

/** Pomiar przed nawigacją zachowuje pozycję wiersza sprzed schowania klawiatury. */
export function selectDestination(view: View | null, title: string, select: () => void) {
  pending = null;
  let finished = false;
  const finish = (rect?: TransitionRect) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (
      rect &&
      [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
      rect.width > 0 &&
      rect.height > 0
    ) {
      pending = { title, rect, at: Date.now() };
    }
    select();
  };
  const timer = setTimeout(() => finish(), 48);
  if (!view) return finish();
  view.measureInWindow((x, y, width, height) => finish({ x, y, width, height }));
}

export function takeDestinationSource(title: string): string | undefined {
  const source = pending;
  pending = null;
  if (!source || source.title !== title || Date.now() - source.at > 600) return;
  return JSON.stringify(source.rect);
}

export function parseDestinationSource(raw?: string): TransitionRect | null {
  if (!raw) return null;
  try {
    const rect = JSON.parse(raw) as TransitionRect;
    return rect &&
      [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
      rect.width > 0 &&
      rect.height > 0
      ? rect
      : null;
  } catch {
    return null;
  }
}
