/** Minuty od 2020-01-01 00:00 UTC. Wspólna baza dla kanałów czasowych. */
function minutesSince2020(year, month, day, hour, minute) {
  const daysSinceEpoch = Math.floor(Date.UTC(year, month - 1, day) / 86400000);
  return (daysSinceEpoch - 18262) * 1440 + hour * 60 + minute;
}

// Podglądy mają wyższy kod niż nightly; prod może je zaktualizować.
const PREVIEW_VERSION_CODE_BAND = 500000000;

// Numeracja APK pozostaje zgodna z już wydanym v1.5.2 / v1.12.0.
const PROD_VERSION_CODE_BAND = 700000000;
// Podłoga gęstszej numeracji: v1.12.0 poszło jako 701120001 (stary wzór).
const PROD_VERSION_CODE_DENSE_FLOOR = 701120000;

// versionCode musi być liczbą całkowitą i rosnąć wraz z wydaniami.
// prod < 1.12.1: 700 mln + X*1000000 + Y*10000 + Z*100 + BUILD_NUMBER
//   (v1.5.4 = 701050401, v1.12.0 = 701120001; bez zmian dla F-Droid / sideload).
// prod >= 1.12.1: gęściej, bez skoku +10000 przy minorze (Play ostrzega przy lukach).
//   701120000 + (major-1)*100000 + minor*100 + patch*10 + BUILD_NUMBER
//   v1.12.1 -> 701121211, v1.13.0 -> 701121301, v2.0.0 -> 701220001.
// nightly: nightly-YYYYMMDD-HHMM-* -> minuty od 2020-01-01.
// podglądy: dev-YYYYMMDD-HHMM-*, test-YYYYMMDD-HHMM-* -> banda podglądów + minuty.
// AAB: ANDROID_VERSION_CODE ze wspólnego licznika workflow Play.
// Brak dopasowania (np. wersja z app.json) -> 1.
function versionCodeFromVersion(version) {
  const BUILD_NUMBER = Math.min(Math.max(Number(process.env.BUILD_NUMBER) || 1, 1), 99);
  if (process.env.ANDROID_VERSION_CODE !== undefined) {
    const value = process.env.ANDROID_VERSION_CODE;
    const code = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(code) || code > 2100000000) {
      throw new Error('ANDROID_VERSION_CODE musi być liczbą całkowitą od 1 do 2100000000.');
    }
    return code;
  }

  const semver = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (semver) {
    const major = Number(semver[1]);
    const minor = Number(semver[2]);
    const patch = Number(semver[3]);
    // Od 1.12.1: gęstszy wzór (powyżej już wydanego 701120001).
    if (major > 1 || (major === 1 && (minor > 12 || (minor === 12 && patch >= 1)))) {
      return (
        PROD_VERSION_CODE_DENSE_FLOOR +
        (major - 1) * 100000 +
        minor * 100 +
        patch * 10 +
        BUILD_NUMBER
      );
    }
    return PROD_VERSION_CODE_BAND + major * 1000000 + minor * 10000 + patch * 100 + BUILD_NUMBER;
  }

  const dated = /^(nightly|dev|test|play)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(version);
  if (dated) {
    const minutes = minutesSince2020(
      Number(dated[2]),
      Number(dated[3]),
      Number(dated[4]),
      Number(dated[5]),
      Number(dated[6]),
    );
    if (dated[1] === 'nightly') return minutes;
    if (dated[1] === 'play') {
      throw new Error('Build Play wymaga ANDROID_VERSION_CODE ze wspólnego licznika AAB.');
    }
    return PREVIEW_VERSION_CODE_BAND + minutes;
  }

  return 1;
}

module.exports = { versionCodeFromVersion };

if (require.main === module) {
  const version = process.argv[2] || process.env.APP_VERSION;
  if (!version) throw new Error('Podaj APP_VERSION lub wersję jako argument.');
  process.stdout.write(String(versionCodeFromVersion(version)));
}
