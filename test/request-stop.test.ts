import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRequestStop } from '../src/gtfs/requestStop';

test('rozpoznaje potwierdzony przystanek na żądanie i zachowuje jego nazwę', () => {
  assert.deepEqual(describeRequestStop('Park Wschodni', true), { name: 'Park Wschodni', onRequest: true });
  assert.deepEqual(describeRequestStop('Park Wschodni'), { name: 'Park Wschodni', onRequest: false });
});

test('rozpoznaje dopiski ze starszych rozkładów i odróżnia je od właściwej nazwy', () => {
  for (const suffix of ['NŻ', '(N/Ż)', 'n/z', '(na życzenie)', 'na żądanie']) {
    assert.deepEqual(describeRequestStop(`Kadłub ${suffix}`), { name: 'Kadłub', onRequest: true });
  }
  assert.deepEqual(describeRequestStop('Dworzec NZ'), { name: 'Dworzec NZ', onRequest: false });
});
