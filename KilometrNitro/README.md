# Kilometr na Nitro UI

Android i iOS korzystają z Nitro UI 0.6.1. `src/` i `modules/` zawierają współdzielony kod rozkładów, routingu, map, biletów, danych użytkownika oraz widgetów.

## Budowanie

W katalogu głównym uruchom `npm ci`, potem w `KilometrNitro/` uruchom `bun install --frozen-lockfile`. Instalacja generuje konfigurację natywną. Android używa JDK 17, SDK 36, NDK 29.0.14206865 i CMake 3.22.1. iOS potrzebuje Xcode 27 na Apple Silicon. Weryfikacja typów to `npm --prefix KilometrNitro run typecheck`.

| Pipeline | Wynik |
| --- | --- |
| GitHub `Build & Release` | `kilometr-prod.apk`, `app-release.aab` i `kilometr-unsigned.ipa` na `prod`. Tylko APK na `nightly`. |
| GitHub `Build Play AAB` | Podpisany AAB do ręcznego uploadu w Google Play Console, razem z mapowaniem R8. |
| GitHub `Build IPA` | IPA do sideloadu. Podpisany `kilometr-app-store.ipa` opcjonalnie jako osobny artefakt Actions. |
| Azure APK | Podgląd z komentarza `build machen !!!` na PR `dev → main`, artefakt z dowolnej gałęzi lub APK dla kanału wydania. Podgląd dołącza mapę Hermesa. |
| GitHub `Build unsigned F-Droid APK` | Niepodpisany APK z platformową lokalizacją bez GMS. |

Android obsługuje `arm64-v8a` i `x86_64`. Minimum to Android 8 (API 26). iOS wymaga 16.4 lub nowszego.

## Symulator iOS

Na Macu z Apple Silicon zainstaluj raz pełne [Xcode 27](https://developer.apple.com/xcode/resources/). W Terminalu przejdź do katalogu głównego repozytorium i uruchom:

```sh
./scripts/ios-simulator.sh
```

Skrypt dokończy konfigurację Xcode, pobierze środowisko iOS, jeśli go brakuje, i doinstaluje potrzebne narzędzia. Może poprosić o hasło administratora przy pierwszym uruchomieniu. Otworzy iPhone’a w symulatorze i uruchomi build Release Nitro UI z dołączonym kodem JS. Konto deweloperskie i certyfikat Apple są zbędne.

Ścieżka do katalogu `.ios-simulator/logi.*` pojawi się w terminalu. Znajdziesz tam `build.log` (Xcode), `app.log` (wyjście aplikacji) i `system.log` (logi systemowe aplikacji i widgetów). Wciśnij Ctrl+C, żeby skończyć zbieranie logów. Skrypt zachowuje symulator i dane między uruchomieniami.

Gotowy pakiet dla symulatora możesz uruchomić przez `./scripts/ios-simulator.sh --app /ścieżka/NitroUI.app`, także z katalogu `.ios-simulator/build/Build/Products/Release-iphonesimulator/` po pierwszej kompilacji. Pliki IPA z wydań są zbudowane dla fizycznego iPhone’a. Jeśli Xcode jest poza `/Applications/Xcode.app`, wskaż jego katalog `Contents/Developer` zmienną `DEVELOPER_DIR`. Konkretny iPhone z listy `xcrun simctl list devices available` wybierzesz zmienną `KILOMETR_SIM_UDID`.

## Podpis i wersje

**Android.** Wydania używają `app.kilometr`, istniejących sekretów `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEYSTORE_ALIAS` i opcjonalnego `ANDROID_KEYSTORE_KEY_PASSWORD`. Te same nazwy obowiązują w GitHub i Azure. Opcjonalne `ANDROID_UPLOAD_CERT_SHA256` przypina odcisk SHA-256 certyfikatu uploadu z Play Console. APK bez klucza wydania ma identyfikator `app.kilometr.preview`. AAB i produkcyjne APK wymagają klucza.

Produkcja zachowuje format tagów i wersji APK oraz dotychczasowy licznik kodów Play. W repozytorium GitHub można ustawić `PLAY_PUBLISHED_VERSION_CODE` na najwyższy kod użyty w Play Console, także na torach testowych. Workflow przerwie build, jeśli wyliczony kod jest niższy lub równy. Play podpisuje dostarczane użytkownikom aktualizacje swoim kluczem aplikacji. Bezpośredni APK aktualizuje istniejącą instalację podpisaną zgodnym kluczem.

**iOS.** Identyfikator aplikacji to `app.kilometr`, rozszerzenia `app.kilometr.liveactivity`, a grupy danych `group.app.kilometr.widgets`. Oba targety dostają tę samą wersję i numer kompilacji od CI.

Aby włączyć eksport do App Store Connect, ustaw w GitHub zmienną `IOS_TEAM_ID` istniejącego zespołu Apple oraz sekrety:

- `IOS_DISTRIBUTION_P12_BASE64` i `IOS_DISTRIBUTION_P12_PASSWORD` dla certyfikatu Apple Distribution z kluczem prywatnym.
- `IOS_APP_PROFILE_BASE64` i `IOS_WIDGET_PROFILE_BASE64` dla dwóch profili App Store wskazanych wyżej identyfikatorów i grupy danych.

Eksport uruchamia ręczna opcja `sign_for_app_store` w `Build IPA` lub zmienna `IOS_APP_STORE_SIGNING=1` dla automatycznego wydania `prod`. Podpisane IPA pojawia się w artefaktach jako `kilometr-ios-app-store`.

## Sprawdzenie przed wydaniem

Wgraj AAB na tor wewnętrzny Google Play i zainstaluj aktualizację na telefonie z dotychczasową wersją oraz danymi. Po aktualizacji sprawdź zapisane miejsca i połączenia, offline, bilety, widgety, alarm oraz link `kilometr://`. Na iOS sprawdź aktualizację z TestFlight, widgety i Live Activity. Wersja Nitro korzysta z istniejących ścieżek plików aplikacji dla ustawień oraz lokalnych baz SQLite.
