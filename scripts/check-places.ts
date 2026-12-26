/**
 * Sprawdzenie miejsc per-miasto (kubełki KV + klasyfikacja do migracji).
 *
 * Uruchomienie: `npm run check:places`
 *
 * Samo KV i locki to I/O, którego nie da się zasymulować sensownie - tu
 * chronimy czystą logikę, od której zależy, czy miejsce trafi do dobrego
 * kubełka: `cityKey` (Wrocław trzyma legacy klucz) i `suggestCityForCoords`
 * (decyduje o przenosinach z legacy kubełka przy migracji).
 */

import { cityKey, getCity, isCityId, isOutsideCity, resolveSupportedCityId, suggestCityForCoords } from '../src/cities';

let passed = 0;
const failures: string[] = [];
let section = '';

function describe(name: string): void {
  section = name;
  console.log(`\n== ${name}`);
}

function expect<T>(label: string, got: T, want: T): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    passed++;
    console.log(`   ok    ${label} = ${JSON.stringify(got)}`);
    return;
  }
  failures.push(`${section} → ${label}: ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`);
  console.log(`   FAIL  ${label} = ${JSON.stringify(got)} (oczekiwano ${JSON.stringify(want)})`);
}

describe('Klucze kubełków per-miasto');
{
  expect('Wrocław trzyma legacy klucz', cityKey('kilometr.places', 'wroclaw'), 'kilometr.places');
  expect('Kraków dokleja sufiks', cityKey('kilometr.places', 'krakow'), 'kilometr.places.krakow');
  expect('GZM dokleja sufiks', cityKey('kilometr.places', 'gzm'), 'kilometr.places.gzm');
  expect(
    'historia tak samo',
    cityKey('kilometr.trip_history', 'krakow'),
    'kilometr.trip_history.krakow',
  );
  expect(
    'trasy tak samo',
    cityKey('kilometr.saved_routes', 'krakow'),
    'kilometr.saved_routes.krakow',
  );
  expect(
    'dwa miasta to dwa klucze',
    cityKey('kilometr.places', 'wroclaw') !== cityKey('kilometr.places', 'krakow'),
    true,
  );
}

describe('Klasyfikacja współrzędnych do miasta (migracja)');
{
  expect('Rynek we Wrocławiu', suggestCityForCoords(51.1079, 17.0385)?.id, 'wroclaw');
  expect('Biskupin we Wrocławiu', suggestCityForCoords(51.115, 17.1)?.id, 'wroclaw');
  expect('Rynek Główny w Krakowie', suggestCityForCoords(50.0614, 19.9366)?.id, 'krakow');
  expect('Balice w Krakowie', suggestCityForCoords(50.0777, 19.7848)?.id, 'krakow');
  expect('Katowice w GZM', suggestCityForCoords(50.2649, 19.0238)?.id, 'gzm');
  expect('Gliwice w GZM', suggestCityForCoords(50.2945, 18.6714)?.id, 'gzm');
  // Najdalsza stacja GZM (Rudziniec Gliwicki, ~46 km) musi łapać się promienia...
  expect('Rudziniec Gliwicki w GZM', suggestCityForCoords(50.3666, 18.4042)?.id, 'gzm');
  // ...ale Bielsko (~49,5 km) już nie: promień ma sufit.
  expect('Bielsko-Biała to własne miasto', suggestCityForCoords(49.8224, 19.0444)?.id ?? null, 'bielskobiala');
  expect('Pałac Kultury w Warszawie', suggestCityForCoords(52.2319, 21.0067)?.id, 'warszawa');
  expect('Metro Młociny w Warszawie', suggestCityForCoords(52.2905, 20.9308)?.id, 'warszawa');
  expect('Stary Rynek w Poznaniu', suggestCityForCoords(52.4084, 16.9336)?.id, 'poznan');
  expect('Swarzędz w Poznaniu', suggestCityForCoords(52.4124, 17.0776)?.id, 'poznan');
  // Środa Wielkopolska (~31 km) to najdalszy punkt aglomeracji...
  expect('Środa Wlkp. w Poznaniu', suggestCityForCoords(52.2277, 17.2787)?.id, 'poznan');
  // ...a Września (~50 km) już poza nią.
  expect('Września to własne miasto', suggestCityForCoords(52.326, 17.5866)?.id ?? null, 'wrzesnia');
  expect('Długi Targ w Trójmieście', suggestCityForCoords(54.3485, 18.6533)?.id, 'trojmiasto');
  expect('Orłowo w Trójmieście', suggestCityForCoords(54.48, 18.55)?.id, 'trojmiasto');
  // Wejherowo (~28 km od Sopotu) to najdalszy punkt aglomeracji...
  expect('Wejherowo w Trójmieście', suggestCityForCoords(54.6036, 18.2317)?.id, 'trojmiasto');
  // ...a Słupsk (~70 km) już poza nią.
  expect('Słupsk to własne miasto (od 2026)', suggestCityForCoords(54.4647, 17.0286)?.id ?? null, 'slupsk');
  expect('Piotrkowska w Łodzi', suggestCityForCoords(51.7592, 19.455)?.id, 'lodz');
  expect('Manufaktura w Łodzi', suggestCityForCoords(51.7813, 19.4448)?.id, 'lodz');
  // Zgierz (~25 km) to najdalszy punkt aglomeracji...
  expect('Zgierz w Łodzi', suggestCityForCoords(51.854, 19.125)?.id, 'lodz');
  // ...a Sieradz (~53 km) już poza nią.
  expect('Sieradz to własne miasto', suggestCityForCoords(51.593, 18.73)?.id ?? null, 'sieradz');
  expect('Brama Portowa w Szczecinie', suggestCityForCoords(53.4285, 14.5528)?.id, 'szczecin');
  expect('Dąbie w Szczecinie', suggestCityForCoords(53.39, 14.67)?.id, 'szczecin');
  // Police (~13 km) to najdalszy punkt strefy...
  expect('Police w Szczecinie', suggestCityForCoords(53.55, 14.575)?.id, 'szczecin');
  // ...a Stargard (~33 km) już poza nią.
  expect('Stargard to własne miasto', suggestCityForCoords(53.34, 15.04)?.id ?? null, 'stargard');
  expect('Rynek w Kielcach', suggestCityForCoords(50.8717, 20.6314)?.id, 'kielce');
  expect('Kadzielnia w Kielcach', suggestCityForCoords(50.8556, 20.6176)?.id, 'kielce');
  // Obice Szkoła (~21 km) to najdalszy przystanek strefy ZTM...
  expect('Obice w Kielcach', suggestCityForCoords(50.68369, 20.60016)?.id, 'kielce');
  // ...a Skarżysko-Kamienna (~32 km) już poza nią.
  expect('Skarżysko to własne miasto', suggestCityForCoords(51.1146, 20.8693)?.id ?? null, 'skarzysko');
  expect('Stare Miasto w Olsztynie', suggestCityForCoords(53.7778, 20.4778)?.id, 'olsztyn');
  expect('Dworzec Główny w Olsztynie', suggestCityForCoords(53.7839, 20.4947)?.id, 'olsztyn');
  expect('Kortowo w Olsztynie', suggestCityForCoords(53.759, 20.457)?.id, 'olsztyn');
  // Barczewo (~16 km) to najdalszy punkt strefy...
  expect('Barczewo w Olsztynie', suggestCityForCoords(53.8489, 20.6911)?.id, 'olsztyn');
  // ...a Ostróda (~35 km) już poza nią.
  expect('Ostróda to własne miasto', suggestCityForCoords(53.6965, 19.9651)?.id ?? null, 'ostroda');
  expect('Rynek Kościuszki w Białymstoku', suggestCityForCoords(53.1325, 23.1688)?.id, 'bialystok');
  expect('Choroszcz w Białymstoku', suggestCityForCoords(53.1428, 22.9186)?.id, 'bialystok');
  // Niewodnica (~24 km) to najdalszy punkt strefy...
  expect('Niewodnica w Białymstoku', suggestCityForCoords(52.9213, 23.0966)?.id, 'bialystok');
  // ...a Sokółka (~38 km) już poza nią.
  expect('Sokółka poza Białymstokiem', suggestCityForCoords(53.4078, 23.5008)?.id ?? null, null);
  expect('Dworzec Główny w Opolu', suggestCityForCoords(50.663364, 17.928717)?.id, 'opole');
  expect('Czarnowąsy w Opolu', suggestCityForCoords(50.740002, 17.911322)?.id, 'opole');
  expect('Wrzoski w Opolu', suggestCityForCoords(50.686375, 17.813322)?.id, 'opole');
  // Prószków (~10 km) to najdalszy punkt strefy MZK na południu...
  expect('Prószków w Opolu', suggestCityForCoords(50.579609, 17.869724)?.id, 'opole');
  // ...a Brzeg (~39 km) już poza nią (i poza Wrocławiem).
  expect('Brzeg poza Opolem', suggestCityForCoords(50.8606, 17.4707)?.id ?? null, null);
  expect('Strzelce Opolskie poza Opolem', suggestCityForCoords(50.5105, 18.3006)?.id ?? null, null);
  expect('Rynek w Rzeszowie', suggestCityForCoords(50.0379, 22.0044)?.id, 'rzeszow');
  // Albigowa (~17 km) to najdalszy przystanek ZTM...
  expect('Albigowa w Rzeszowie', suggestCityForCoords(50.0151, 22.2293)?.id, 'rzeszow');
  // ...a Przemyśl (~60 km) już poza strefą.
  expect('Przemyśl to własne miasto', suggestCityForCoords(49.7835, 22.7846)?.id ?? null, 'przemysl');
  expect('Zamek w Lublinie', suggestCityForCoords(51.2515, 22.5695)?.id, 'lublin');
  expect('Felicity w Lublinie', suggestCityForCoords(51.23, 22.6135)?.id, 'lublin');
  // Świdnik (~10 km) i Niemce (~13 km) to najdalsze punkty strefy...
  expect('Świdnik w Lublinie', suggestCityForCoords(51.22, 22.71)?.id, 'lublin');
  expect('Niemce w Lublinie', suggestCityForCoords(51.36, 22.52)?.id, 'lublin');
  // ...a Lubartów (~24 km) już poza nią.
  expect('Lubartów poza Lublinem', suggestCityForCoords(51.46, 22.61)?.id ?? null, null);

  expect('ocean do nikogo', suggestCityForCoords(0, 0)?.id ?? null, null);
  expect('NaN do nikogo', suggestCityForCoords(NaN, 17)?.id ?? null, null);
}

describe('Rejestr miast');
{
  expect('nieznane id to Wrocław', getCity('berlin').id, 'wroclaw');
  expect('isCityId zna prawdziwe id', isCityId('wroclaw'), true);
  expect('isCityId odrzuca nieznane id', isCityId('berlin'), false);
}

describe("Strefy obsługi i mniejsze miejscowości (GZM i aglomeracje)");
{
  // Mniejsze miejscowości i wsie GZM w suggestCityForCoords (bounding box + promień)
  expect("Toszek w GZM", suggestCityForCoords(50.4556, 18.5175)?.id, "gzm");
  expect("Wielowieś w GZM", suggestCityForCoords(50.51, 18.6144)?.id, "gzm");
  expect("Tworóg w GZM", suggestCityForCoords(50.5333, 18.7167)?.id, "gzm");
  expect("Krupski Młyn w GZM", suggestCityForCoords(50.575, 18.625)?.id, "gzm");
  expect("Siewierz w GZM", suggestCityForCoords(50.47, 19.23)?.id, "gzm");
  expect("Pyrzowice (lotnisko) w GZM", suggestCityForCoords(50.4683, 19.0792)?.id, "gzm");
  expect("Knurów w GZM", suggestCityForCoords(50.2197, 18.6811)?.id, "gzm");
  expect("Psary w GZM", suggestCityForCoords(50.3833, 19.1167)?.id, "gzm");
  expect("Bojszowy w GZM", suggestCityForCoords(50.0667, 19.1)?.id, "gzm");
  expect("Kobiór w GZM", suggestCityForCoords(50.0667, 18.9333)?.id, "gzm");
  expect("Chełm Śląski w GZM", suggestCityForCoords(50.1167, 19.2)?.id, "gzm");
  expect("Pyskowice w GZM", suggestCityForCoords(50.3986, 18.6272)?.id, "gzm");
  expect("Radzionków w GZM", suggestCityForCoords(50.4025, 18.9056)?.id, "gzm");

  // isOutsideServiceArea dla aktywnego GZM
  expect("isOutsideServiceArea Toszek (GZM)", isOutsideCity(getCity("gzm"), 50.4556, 18.5175), false);
  expect("isOutsideServiceArea Tworóg (GZM)", isOutsideCity(getCity("gzm"), 50.5333, 18.7167), false);
  expect("isOutsideServiceArea Siewierz (GZM)", isOutsideCity(getCity("gzm"), 50.47, 19.23), false);
  expect("isOutsideServiceArea Knurów (GZM)", isOutsideCity(getCity("gzm"), 50.2197, 18.6811), false);
  expect("isOutsideServiceArea Bojszowy (GZM)", isOutsideCity(getCity("gzm"), 50.0667, 19.1), false);
  expect("isOutsideServiceArea Bielsko-Biała (poza GZM)", isOutsideCity(getCity("gzm"), 49.8224, 19.0444), true);
  expect("isOutsideServiceArea Strzelce Opolskie (poza GZM)", isOutsideCity(getCity("gzm"), 50.5105, 18.3006), true);
  expect("isOutsideServiceArea Częstochowa (poza GZM)", isOutsideCity(getCity("gzm"), 50.8118, 19.1203), true);

  // resolveSupportedCityId (tekst z reverse geocodingu)
  expect("resolve Knurów", resolveSupportedCityId("Knurów"), "gzm");
  expect("resolve Psary", resolveSupportedCityId("Psary"), "gzm");
  expect("resolve gmina Tworóg", resolveSupportedCityId("gmina Tworóg"), "gzm");
  expect("resolve Pyrzowice", resolveSupportedCityId("Pyrzowice"), "gzm");
  expect("resolve Bojszowy", resolveSupportedCityId("Bojszowy"), "gzm");
  expect("resolve Wejherowo", resolveSupportedCityId("Wejherowo"), "trojmiasto");
  expect("resolve Pruszków", resolveSupportedCityId("Pruszków"), "pruszkow");
  expect("resolve Zgierz", resolveSupportedCityId("Zgierz"), "zgierz");
  expect("resolve Swarzędz", resolveSupportedCityId("Swarzędz"), "poznan");
  expect("resolve Wieliczka", resolveSupportedCityId("Wieliczka"), "wieliczka");
  expect("resolve Długołęka", resolveSupportedCityId("Długołęka"), "wroclaw");
  expect("resolve Bielsko-Biała", resolveSupportedCityId("Bielsko-Biała"), "bielskobiala");
  expect("resolve Grudziądz", resolveSupportedCityId("Grudziądz"), "grudziadz");
  expect("resolve Strzelce Opolskie (nieobsługiwane)", resolveSupportedCityId("Strzelce Opolskie"), undefined);
  expect("resolve null", resolveSupportedCityId(null), undefined);
}

console.log(`\n${'='.repeat(52)}`);
if (failures.length === 0) {
  console.log(`WSZYSTKO OK - ${passed} asercji`);
  process.exit(0);
}
console.log(`${failures.length} NIEUDANYCH z ${passed + failures.length}:`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(1);
