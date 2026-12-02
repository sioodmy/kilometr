import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { View } from 'react-native';
import {
  parseDestinationSource,
  selectDestination,
  takeDestinationSource,
} from '../src/services/destinationTransition';

it('przekazuje pomiar tylko raz i tylko dla wybranego celu', () => {
  const view = { measureInWindow: (cb: (...values: number[]) => void) => cb(16, 200, 360, 76) };
  selectDestination(view as View, 'Dworzec', () => {
    const raw = takeDestinationSource('Dworzec');
    assert.deepEqual(parseDestinationSource(raw), { x: 16, y: 200, width: 360, height: 76 });
    assert.equal(takeDestinationSource('Dworzec'), undefined);
  });
  selectDestination(view as View, 'Dworzec', () => {
    assert.equal(takeDestinationSource('Rynek'), undefined);
  });
});

it('spóźniony pomiar nie ponawia nawigacji po fallbacku', async () => {
  let measured: ((x: number, y: number, w: number, h: number) => void) | undefined;
  const view = { measureInWindow: (cb: typeof measured) => { measured = cb; } };
  let calls = 0;
  selectDestination(view as View, 'Dworzec', () => { calls++; });
  await new Promise((resolve) => setTimeout(resolve, 70));
  measured?.(16, 200, 360, 76);
  assert.equal(calls, 1);
  assert.equal(takeDestinationSource('Dworzec'), undefined);
});

it('brak widoku i niepoprawne prostokąty zachowują zwykłą nawigację', () => {
  let calls = 0;
  selectDestination(null, 'Dworzec', () => { calls++; });
  assert.equal(calls, 1);
  for (const raw of [undefined, 'null', '[]', '{}', 'broken',
    '{"x":0,"y":0,"width":0,"height":76}',
    '{"x":"0","y":0,"width":360,"height":76}']) {
    assert.equal(parseDestinationSource(raw), null);
  }
});
