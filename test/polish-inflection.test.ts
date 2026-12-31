import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanStationNameForSpeech,
  evaluateLandmarkPoi,
  inflectStopName,
  isBareBikeSystemName,
} from '../src/services/bikeNavigation/polishGrammar';

describe('Polska odmiana przystanków (inflectStopName)', () => {
  const genCases: Array<[string, string]> = [
    // Wrocław
    ['Biskupin', 'Biskupina'],
    ['Sępolno', 'Sępolna'],
    ['Krzyki', 'Krzyków'],
    ['Psie Pole', 'Psiego Pola'],
    ['Leśnica', 'Leśnicy'],
    ['Oporów', 'Oporowa'],
    ['Wrocław Główny', 'Wrocławia Głównego'],
    ['Plac Grunwaldzki', 'Placu Grunwaldzkiego'],
    ['Galeria Dominikańska', 'Galerii Dominikańskiej'],
    ['Hala Stulecia', 'Hali Stulecia'],
    ['Dworzec Główny', 'Dworca Głównego'],
    ['Zajezdnia Borek', 'Zajezdni Borek'],
    ['Pętla Krzyki', 'Pętli Krzyki'],
    ['Szpital Wojskowy', 'Szpitala Wojskowego'],
    ['Uniwersytet Ekonomiczny', 'Uniwersytetu Ekonomicznego'],
    // Katowice i GZM
    ['Gołonóg Zajezdnia', 'Gołonoga Zajezdni'],
    ['Katowice Sądowa', 'Katowic Sądowej'],
    ['Katowice Sokolska', 'Katowic Sokolskiej'],
    ['Dąbrowa Górnicza Aleja Róż', 'Dąbrowy Górniczej Alei Róż'],
    ['Stadion Śląski', 'Stadionu Śląskiego'],
    ['Spodek', 'Spodka'],
    ['Brynów', 'Brynowa'],
    ['Ligota', 'Ligoty'],
    ['Zawodzie', 'Zawodzia'],
    // Warszawa
    ['Mokotów', 'Mokotowa'],
    ['Ursynów', 'Ursynowa'],
    ['Żoliborz', 'Żoliborza'],
    ['Wilanów', 'Wilanowa'],
    ['Rondo ONZ', 'Ronda ONZ'],
    ['Dworzec Centralny', 'Dworca Centralnego'],
    ['Dworzec Wileński', 'Dworca Wileńskiego'],
    ['Plac Bankowy', 'Placu Bankowego'],
    ['Metro Młociny', 'Metra Młociny'],
    ['Metro Politechnika', 'Metra Politechnika'],
    ['PGE Narodowy', 'PGE Narodowego'],
    ['Złote Tarasy', 'Złotych Tarasów'],
    // Kraków
    ['Nowa Huta', 'Nowej Huty'],
    ['Bronowice', 'Bronowic'],
    ['Krowodrza Górka', 'Krowodrzy Górki'],
    ['Łagiewniki', 'Łagiewnik'],
    ['Czerwone Maki', 'Czerwonych Maków'],
    ['Rondo Mogilskie', 'Ronda Mogilskiego'],
    ['Rondo Grunwaldzkie', 'Ronda Grunwaldzkiego'],
    // Poznań
    ['Rataje', 'Rataj'],
    ['Piątkowo', 'Piątkowa'],
    ['Poznań Główny', 'Poznania Głównego'],
    ['Osiedle Sobieskiego', 'Osiedla Sobieskiego'],
    ['Rondo Kaponiera', 'Ronda Kaponiera'],
    ['Most Teatralny', 'Mostu Teatralnego'],
    // Trójmiasto
    ['Gdańsk Główny', 'Gdańska Głównego'],
    ['Gdynia Główna', 'Gdyni Głównej'],
    ['Wrzeszcz', 'Wrzeszcza'],
    ['Oliwa', 'Oliwy'],
    ['Orunia', 'Oruni'],
    ['Brama Wyżynna', 'Bramy Wyżynnej'],
    // Łódź
    ['Retkinia', 'Retkini'],
    ['Widzew', 'Widzewa'],
    ['Bałuty', 'Bałut'],
    ['Teofilów', 'Teofilowa'],
    ['Łódź Fabryczna', 'Łodzi Fabrycznej'],
    ['Łódź Kaliska', 'Łodzi Kaliskiej'],
    // Ogólne
    ['Rynek', 'Rynku'],
    ['Politechnika', 'Politechniki'],
    ['Uniwersytet', 'Uniwersytetu'],
  ];

  it('odmienia nazwy przystanków z 7 aglomeracji w dopełniaczu', () => {
    for (const [input, expected] of genCases) {
      assert.equal(inflectStopName(input, 'gen'), expected, `gen(${input})`);
    }
  });

  it('odmienia nazwy przystanków w bierniku, miejscowniku i narzędniku', () => {
    assert.equal(inflectStopName('Galeria Dominikańska', 'acc'), 'Galerię Dominikańską');
    assert.equal(inflectStopName('Nowa Huta', 'acc'), 'Nową Hutę');
    assert.equal(inflectStopName('Dworzec Główny', 'loc'), 'Dworcu Głównym');
    assert.equal(inflectStopName('Plac Grunwaldzki', 'loc'), 'Placu Grunwaldzkim');
    assert.equal(inflectStopName('Rondo ONZ', 'loc'), 'Rondzie ONZ');
    assert.equal(inflectStopName('Rondo Reagana', 'loc'), 'Rondzie Reagana');
    assert.equal(inflectStopName('Aleja Hallera', 'loc'), 'Alei Hallera');
    assert.equal(inflectStopName('Plac Kościuszki', 'loc'), 'Placu Kościuszki');
    assert.equal(inflectStopName('Rondo Powstańców Śląskich', 'loc'), 'Rondzie Powstańców Śląskich');
    assert.equal(inflectStopName('Wielka', 'loc'), 'Wielkiej');
    assert.equal(inflectStopName('Długa', 'loc'), 'Długiej');
    assert.equal(inflectStopName('Ślężna', 'loc'), 'Ślężnej');
    assert.equal(inflectStopName('Spodek', 'loc'), 'Spodku');
    assert.equal(inflectStopName('Hala Stulecia', 'inst'), 'Halą Stulecia');
    assert.equal(inflectStopName('Stadion Śląski', 'inst'), 'Stadionem Śląskim');
    assert.equal(inflectStopName('Nowy Świat', 'inst'), 'Nowym Światem');
  });

  it('nie zawiera myślników zdaniowych w wynikach odmiany', () => {
    for (const [input] of genCases) {
      for (const c of ['gen', 'acc', 'loc', 'inst'] as const) {
        const out = inflectStopName(input, c);
        assert.ok(!out.includes('\u2014') && !out.includes('\u2013') && !out.includes(' - '), `myślnik w: ${out}`);
      }
    }
  });
});

describe('Wykrywanie gołej nazwy systemu rowerowego (isBareBikeSystemName)', () => {
  it('wykrywa same nazwy systemów z opcjonalnym numerem', () => {
    assert.equal(isBareBikeSystemName('Metrorower'), true);
    assert.equal(isBareBikeSystemName('Metrorower #27669'), true);
    assert.equal(isBareBikeSystemName('WRM #65012'), true);
    assert.equal(isBareBikeSystemName('Veturilo 9412'), true);
    assert.equal(isBareBikeSystemName('Mevo 1234'), true);
    assert.equal(isBareBikeSystemName('Nextbike'), true);
    assert.equal(isBareBikeSystemName('LRM #123'), true);
  });

  it('nie odrzuca nazw stacji zawierających lokalizację', () => {
    assert.equal(isBareBikeSystemName('WRM Rynek'), false);
    assert.equal(isBareBikeSystemName('WRM #65012 - Rynek'), false);
    assert.equal(isBareBikeSystemName('Metrorower #27458 - Plac Wolności'), false);
    assert.equal(isBareBikeSystemName('Veturilo 9412 - Rondo ONZ'), false);
    assert.equal(cleanStationNameForSpeech('Metrorower #27458'), 'Metrorower');
    assert.equal(cleanStationNameForSpeech('WRM #65012 - Rynek'), 'Rynek');
  });
});

describe('Rozszerzony słownik polskich POI w evaluateLandmarkPoi', () => {
  const poiCases: Array<[string, string, string]> = [
    ['Pałac Kultury', 'before', 'za Pałacem Kultury'],
    ['ZOO', 'ahead', 'do zoo'],
    ['Tauron Arena', 'before', 'za Tauron Areną'],
    ['Manufaktura', 'at', 'przy Manufakturze po prawej'],
    ['Stary Browar', 'ahead', 'do Starego Browaru'],
    ['Wroclavia', 'before', 'za Wroclavią'],
    ['Urząd Miasta', 'ahead', 'do Urzędu Miasta'],
    ['Politechnika Wrocławska', 'before', 'za Politechniką Wrocławską'],
    ['Uniwersytet Jagielloński', 'ahead', 'do Uniwersytetu Jagiellońskiego'],
    ['Media Expert', 'before', 'za Media Expert'],
  ];

  it('odrzuca ukryte sieci lokalowe (Action, Pepco, Hebe, TEDi, Dealz) bez weryfikacji DeepSeek', () => {
    for (const name of ['Action', 'Pepco', 'Hebe', 'TEDi', 'Dealz']) {
      assert.equal(
        evaluateLandmarkPoi({
          name,
          class: 'shop',
          subclass: 'convenience',
          rank: 10,
          lat: 51.1,
          lon: 17.0,
        }),
        null,
        `${name} powinien zostać odrzucony bez weryfikacji`,
      );
      const verified = evaluateLandmarkPoi({
        name,
        class: 'shop',
        subclass: 'convenience',
        rank: 10,
        lat: 51.1,
        lon: 17.0,
        navVoice: true,
        navSalience: 80,
        navAt: `przy sklepie ${name}`,
        navBefore: `za sklepem ${name}`,
        navAhead: `do sklepu ${name}`,
      });
      assert.equal(verified?.phraseFor('ahead', 'right'), `do sklepu ${name}`);
    }
  });

  it('rozpoznaje i odmienia popularne polskie POI', () => {
    for (const [name, rel, expected] of poiCases) {
      const res = evaluateLandmarkPoi({
        name,
        class: 'building',
        subclass: 'landmark',
        rank: 10,
        lat: 51.1,
        lon: 17.0,
      });
      assert.ok(res, `brak dopasowania dla: ${name}`);
      assert.equal(res.phraseFor(rel as 'before' | 'at' | 'ahead', 'right'), expected, `POI ${name} (${rel})`);
    }
  });
});
