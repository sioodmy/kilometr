# APK bez Google Play Services

Workflow `Build unsigned F-Droid APK` buduje Nitro UI z lokalizacją opartą na systemowym Android LocationManager i bez Google Play Services. Zachowuje identyfikator `app.kilometr` oraz numerację APK. Artefakt jest niepodpisany i wymaga podpisu dystrybutora.

Do uruchomienia workflow podaj wersję w formacie `vX.Y.Z`. Pipeline sprawdza uprawnienia, brak podpisu, ABI i zależności wykonawcze. W katalogu głównym `npm run check:fdroid` kontroluje metadane sklepu.

[Metadane F-Droid](../metadata/app.kilometr.yml) wskazują historyczne wydanie v1.5.4. Przed zgłoszeniem Nitro do F-Droid trzeba zweryfikować nową recepturę pod kątem zasad budowania ze źródeł i zgodności z podpisem używanym w tym kanale.
