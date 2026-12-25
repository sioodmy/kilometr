/**
 * atrapy natywnych modułów Expo dla skryptów sprawdzających.
 *
 * Logika aplikacji (tracker live, powiadomienia) jest czysta, ale import idzie
 * przez `storage` i `dataManager` aż do `expo-file-system` i `expo-sqlite`,
 * których nie da się załadować w Node. Ten plik podmienia je na atrapy,
 * zanim cokolwiek się zaimportuje.
 *
 * Użycie: `tsx --require ./scripts/stub-expo.cjs scripts/check-*.ts`
 * Uruchamiać TYLKO w skryptach sprawdzających, nigdy w aplikacji.
 */

globalThis.__DEV__ = false;

const Module = require('node:module');

const fsStub = {
  documentDirectory: '/tmp/kilometr-check/',
  cacheDirectory: '/tmp/kilometr-check/cache/',
  EncodingType: { Base64: 'base64', UTF8: 'utf8' },
  makeDirectoryAsync: async () => undefined,
  createDownloadResumable: () => { throw new Error('Brak konfiguracji pobierania w teście'); },
  copyAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: false }),
  readAsStringAsync: async () => '',
  writeAsStringAsync: async () => undefined,
  moveAsync: async () => undefined,
  deleteAsync: async () => undefined,
};

const locationStub = {
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5 },
  getForegroundPermissionsAsync: async () => ({ status: 'denied', granted: false }),
  requestForegroundPermissionsAsync: async () => ({ status: 'denied', granted: false }),
  hasServicesEnabledAsync: async () => false,
  getLastKnownPositionAsync: async () => null,
  watchPositionAsync: async () => ({ remove: () => undefined }),
};

const appStateListeners = new Set();
const reanimatedStub = {
  default: { View: "View" },
  FadeIn: { duration: () => ({ easing: () => ({}) }) },
  FadeOut: { duration: () => ({ easing: () => ({}) }) },
  FadeInDown: { duration: () => ({ distance: () => ({ springify: () => ({ damping: () => ({}) }) }), easing: () => ({}) }) },
  LinearTransition: { duration: () => ({ easing: () => ({}) }) },
  useReducedMotion: () => false,
  useAnimatedStyle: () => ({}),
  useSharedValue: (v) => ({ value: v }),
  withTiming: (v) => v,
  withSpring: (v) => v,
  Easing: { bezier: () => ({}), out: () => ({}), in: () => ({}), inOut: () => ({}), quad: {}, cubic: {} },
  ReduceMotion: { System: "system" },
};

const rnStub = {
  Platform: { OS: 'android', select: (o) => (o.android !== undefined ? o.android : o.default) },
  AppState: {
    currentState: 'active',
    addEventListener: (_type, handler) => {
      appStateListeners.add(handler);
      return { remove: () => appStateListeners.delete(handler) };
    },
    emit(state) {
      this.currentState = state;
      for (const listener of appStateListeners) listener(state);
    },
  },
  StyleSheet: { create: (o) => o },
};

const stubs = {
  'expo-file-system': fsStub,
  'expo-file-system/legacy': fsStub,
  'expo-document-picker': {
    getDocumentAsync: async () => ({ canceled: true, assets: [] }),
  },
  'expo-localization': { getLocales: () => [{ languageCode: 'pl' }] },
  'expo-constants': { default: { executionEnvironment: 'standalone', expoConfig: {} } },
  'expo-sqlite': {
    openDatabaseAsync: async (name) => {
      const base = String(name).replace(/^file:\/\//, '').split('/').pop() || String(name);
      const polskaPath = process.env.POLSKA_DB || '/tmp/opencode/bench/national-real.db';
      if (base === 'kilometr-gtfs-polska.db' && require('node:fs').existsSync(polskaPath)) {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(polskaPath);
        return {
          execAsync: async (sql) => { db.exec(sql); },
          getAllAsync: async (sql, ...params) => db.prepare(sql).all(...params),
          getFirstAsync: async (sql, ...params) => db.prepare(sql).get(...params) ?? null,
          runAsync: async (sql, ...params) => { const r = db.prepare(sql).run(...params); return { lastInsertRowId: 0, changes: r.changes }; },
          withTransactionAsync: async (task) => { db.exec('BEGIN'); try { await task(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } },
          closeAsync: async () => db.close(),
        };
      }
      return {
        execAsync: async () => undefined,
        getAllAsync: async () => [],
        getFirstAsync: async () => null,
        runAsync: async () => ({ lastInsertRowId: 1, changes: 1 }),
        withTransactionAsync: async (task) => task(),
      };
    },
  },
  'expo-sqlite/kv-store': {},
  // api.ts ciągnie expo-location na starcie, a to ładuje cały pakiet `expo`
  // (Expo.fx, expo-asset) i wymaga globali react-native. W testach logiki
  // GPS nie jest wołany, więc atrapa wystarcza.
  'expo-location': locationStub,
  // setActiveCityId (check-lublin) sięga po tripMonitor i widgetSnapshot:
  // bez tych atrap testy logują złapany błąd transformu react-native,
  // a logika „stop kursu po zmianie miasta” nie ma jak dojść do końca.
  'react-native': rnStub,
  'react-native-reanimated': reanimatedStub,
  expo: {
    requireOptionalNativeModule: () => null,
    requireNativeModule: () => ({}),
  },
};

const originalLoad = Module._load;
Module._load = function patched(request, ...rest) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return originalLoad.call(this, request, ...rest);
};
