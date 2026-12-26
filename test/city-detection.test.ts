import assert from 'node:assert/strict';
import test from 'node:test';
import { getCity } from '../src/cities';
import { createCityDetection } from '../src/services/cityDetection';

const { lat: latitude, lon: longitude } = getCity('wroclaw').center;
const fix = { coords: { latitude, longitude } };

test('zgoda uruchamia jeden transfer bez oczekiwania na pobranie bazy', async () => {
  const transfers: string[] = [];
  let reads = 0;
  const detection = createCityDetection(async () => { reads++; return fix; }, (id) => {
    transfers.push(id);
    return new Promise(() => {});
  });
  const first = detection.detect();
  assert.equal(detection.snapshot().phase, 'locating');
  await detection.detect();
  await first;
  await detection.detect();
  assert.equal(reads, 1);
  assert.deepEqual(transfers, ['wroclaw']);
  assert.equal(detection.snapshot().city, 'wroclaw');
});

test('ręczny wybór przed odpowiedzią GPS unieważnia odczyt i pobieranie', async () => {
  const detection = createCityDetection(async () => fix, () => assert.fail('spóźniony transfer'));
  const pending = detection.detect();
  detection.reset();
  await pending;
  assert.deepEqual(detection.snapshot(), { phase: 'idle' });
});

test('odmowa nie odczytuje pozycji, a brak dopasowania nie pobiera domyślnej bazy', async () => {
  let reads = 0;
  const detection = createCityDetection(async () => {
    reads++;
    return { coords: { latitude: 0, longitude: 0 } };
  }, () => assert.fail('brak dopasowania'));
  await detection.detect(async () => ({ granted: false }));
  assert.equal(detection.snapshot().phase, 'denied');
  assert.equal(reads, 0);
  await detection.detect(async () => ({ granted: true }));
  assert.equal(detection.snapshot().phase, 'missing');
  assert.equal(reads, 1);
});

test('po błędzie GPS można ponowić próbę, a brak sieci nie usuwa podpowiedzi', async () => {
  let first = true;
  const detection = createCityDetection(async () => {
    if (first) { first = false; throw new Error('timeout'); }
    return fix;
  }, async () => { throw new Error('offline'); });
  await detection.detect();
  assert.equal(detection.snapshot().phase, 'missing');
  await detection.detect(async () => ({ granted: true }));
  assert.equal(detection.snapshot().city, 'wroclaw');
});
