import assert from 'node:assert/strict';
import test from 'node:test';
import { cityStopId, matchCityStopQuery, parseCityStopId } from '../src/services/cityRouteScope';

test('zakres wyszukiwania rozpoznaje miasto i alias bez otwierania GTFS', () => {
  assert.deepEqual(matchCityStopQuery('Katowice Mickiewicza'), { cityId: 'gzm', query: 'Mickiewicza' });
  assert.deepEqual(matchCityStopQuery('Wroclaw: Psie Pole'), { cityId: 'wroclaw', query: 'Psie Pole' });
  assert.deepEqual(matchCityStopQuery('Ruda Śląska, Chebzie Pętla'), { cityId: 'gzm', query: 'Chebzie Pętla' });
  assert.equal(matchCityStopQuery('Psie Pole'), undefined);
});

test('id przystanku zachowuje zakres miasta i oryginalny identyfikator GTFS', () => {
  assert.deepEqual(parseCityStopId(cityStopId('gzm', 'ztm:1234')), { cityId: 'gzm', stopId: 'ztm:1234' });
  assert.equal(parseCityStopId('stop-1234'), undefined);
  assert.equal(parseCityStopId('city-stop:unknown:1234'), undefined);
});
