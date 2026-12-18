# Kilometr na NitroUI

Target iOS i Android używa NitroUI 0.6.1, Yogi i osobnego `bun.lock`. Rewizja referencyjna aplikacji Expo to `44349655fc261127a930219be6a8d65db29b8d0a`. Identyfikator `app.kilometr.nitro` pozwala zainstalować obie aplikacje obok siebie. Dane testowe można przenieść przez eksport i import kopii zapasowej w aplikacji.

## Ścieżki aplikacji

| Ścieżka w Expo | Implementacja w NitroUI |
| --- | --- |
| `app/onboarding.tsx`, `app/index.tsx` | Wybór miasta, pozycja GPS, wyszukiwanie, zapisane miejsca i ostatnie cele. |
| `app/routes/`, `app/line.tsx`, `app/line-departures.tsx` | Planer RAPTOR, GTFS offline, wyszukiwanie odjazdu i przyjazdu, zapis tras, rozkłady linii i przystanków. |
| `app/map.tsx`, `app/live-map.tsx`, nawigacja podróży | MapLibre, pobieranie paczek offline, pojazdy na żywo i nawigacja z GPS. |
| `app/news.tsx`, `app/article.tsx`, `app/shared.tsx` | Komunikaty miejskie, artykuły, otwieranie i udostępnianie linków podróży. |
| Powiadomienia i widgety | Wspólny monitor podróży, ochrona przesiadek, Live Updates na Androidzie, Live Activities na iOS i budzik odjazdu. |
| `app/settings.tsx` i bilety w szczegółach trasy | Ustawienia trasowania, język, motywy, statystyki, grafika podsumowania, kopie zapasowe i bilety PDF. |

PWA korzysta z istniejącego targetu Expo. Sprawdzenie aktualizacji w miejscu wymaga wersji NitroUI ze zgodnym identyfikatorem, podpisem i dostępem do danych instalacji Expo. Dla widgetów iOS oba targety Xcode wymagają profilu z grupą `group.app.kilometr.nitro`. Przypisanie linków HTTPS do aplikacji wymaga powiązania tej tożsamości z domeną.

## Przygotowanie i weryfikacja

Uruchom polecenia w `KilometrNitro/` na hoście obsługiwanym przez kompilatory Hermes z SDK. Skrypt instalacji generuje powiązania natywne. Na macOS buduje także XCFramework RAPTOR. Android kompiluje RAPTOR ze wspólnej paczki Rust przez CMake i wymaga targetów Rust `aarch64-linux-android` i `x86_64-linux-android`.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run nitro-ui bundle --platform ios --output /tmp/kilometr-nitro-ios.js
bun run nitro-ui bundle --platform android --output /tmp/kilometr-nitro-android.js
```

Weryfikacja na Androidzie i iOS powinna objąć pobranie rozkładu, ponowne wyszukanie tej samej trasy bez sieci, zapis trasy, otwarcie mapy i powrót do wyników. Na zgodnych urządzeniach sprawdź też śledzenie w tle, widżet, akcje powiadomień oraz ponowne uruchomienie z podpiętym PDF. Kompilacja bundli JavaScript na dwie platformy i testy wspólnych usług nie sprawdzają tych zachowań systemowych.
