# Kilometr na NitroUI

Osobny target migracyjny dla iOS i Androida. Punktem odniesienia jest Kilometr z rewizji `44349655fc261127a930219be6a8d65db29b8d0a` i głównym `package-lock.json`. Ten target używa NitroUI 0.6.1, Yoga i własnego `bun.lock`.

Identyfikator `app.kilometr.nitro` pozwala zainstalować target obok aplikacji Expo. Expo nadal obsługuje wydania mobilne oraz PWA. Target NitroUI startuje w przeniesionej części ustawień.

## Zakres

| Ścieżka w Expo | Stan w NitroUI na Androidzie i iOS |
| --- | --- |
| `app/settings.tsx` → Aplikacja → Język | Wybór systemowy lub jeden z czterech języków. Ustawienie trafia do MMKV. |
| `app/settings.tsx` → `app/data-sources.tsx` | Te same sekcje, katalog miast i adresy. Otwieranie linków przez system. Sekcja aktywnego miasta korzysta z domyślnego miasta Kilometra do czasu portu wyboru miasta. |
| `app/settings.tsx` → `app/privacy.tsx` | Te same tłumaczenia polityki, odnośnik kontaktowy i komunikat błędu otwarcia. |
| `app/_layout.tsx`, `app/onboarding.tsx`, `app/index.tsx` | Do przeniesienia są start aplikacji, onboarding, wybór miasta, wyszukiwarka i zapisane miejsca. |
| `app/routes/`, `app/line.tsx`, `app/line-departures.tsx` | Do przeniesienia są routing RAPTOR, harmonogramy i szczegóły podróży. Natywne dane offline wymagają odpowiedników warstwy plikowej i SQLite używanej przez Expo. |
| `app/map.tsx`, `app/live-map.tsx`, `app/news.tsx`, `app/article.tsx` | Do przeniesienia są widok MapLibre, pozycje na żywo, śledzenie podróży i komunikaty. |
| `app/+native-intent.tsx`, `app/shared.tsx`, moduły powiadomień i widgetów | Do przeniesienia są przekierowania systemowe, udostępnianie, powiadomienia i widgety. Pozostałe sekcje ustawień i kopie zapasowe też wymagają portu. |

Brakuje jeszcze odtworzenia ról dostępności przycisków, zaznaczania tekstu polityki prywatności i odświeżenia języka systemowego przy powrocie z tła. Trzeba sprawdzić zapis i powrót na obu platformach oraz migrację danych z istniejącej instalacji.

## Weryfikacja

Instalację z generowaniem projektów natywnych uruchamiaj na hoście obsługiwanym przez SDK. W przypadku Androida użyj środowiska CI zgodnie z zasadami repozytorium.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run nitro-ui bundle --platform ios --output /tmp/kilometr-nitro-ios.js
bun run nitro-ui bundle --platform android --output /tmp/kilometr-nitro-android.js
```

Weryfikacja na urządzeniu obejmuje zmianę języka i ponowne uruchomienie, rozwinięcie listy źródeł, otwarcie adresu operatora i powrót z przeglądarki do tej samej listy oraz otwarcie kontaktu z polityki prywatności. Porównanie należy wykonać z buildem Expo z rewizji referencyjnej.
