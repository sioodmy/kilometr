import { createRequire } from 'node:module';
import { join } from 'node:path';

const resolveFromApp = createRequire(import.meta.url);
const modules: Record<string, string> = {
  'react-native': 'runtime',
  'expo-file-system/legacy': 'files',
  'expo-file-system': 'fileHandle',
  'expo-sqlite': 'sqlite',
  'expo-localization': 'systemLocales',
  'expo-location': 'passiveLocation',
  'expo-router': 'focus',
  'expo-constants': 'constants',
  'expo-document-picker': 'documents',
  'expo-sharing': 'documents',
  'expo-clipboard': 'clipboard',
};

export default function platformModules({ root }: { root: string }) {
  return {
    name: 'kilometr-native-modules',
    resolveId(source: string) {
      if (source === 'react' || source.startsWith('react/')) {
        return resolveFromApp.resolve(source);
      }
      const target = modules[source];
      return target ? join(root, 'src/platform', target + '.ts') : undefined;
    },
    load(id: string) {
      if (id === join(root, '../src/services/writeBinaryFile.ts')) {
        return { code: 'export { writeBinaryFile } from ' + JSON.stringify(join(root, 'src/platform/files.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../src/services/ticketDocumentPicker.ts')) {
        return { code: 'export { getDocumentAsync as pickTicketDocument } from ' + JSON.stringify(join(root, 'src/platform/documents.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../src/services/cityTracking.ts')) {
        return { code: 'export * from ' + JSON.stringify(join(root, 'src/platform/tracking.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../modules/kilometr-maps/index.ts')) {
        return { code: 'export * from ' + JSON.stringify(join(root, 'src/platform/mapServer.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../src/theme/systemPalette.ts')) {
        return { code: 'export * from ' + JSON.stringify(join(root, 'src/platform/systemPalette.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../src/services/notifications/nativeLoaders.ts')) {
        return { code: 'export * from ' + JSON.stringify(join(root, 'src/platform/notifications.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../src/services/androidDepartureAlarm.ts')) {
        return { code: 'export { getAndroidDepartureAlarm } from ' + JSON.stringify(join(root, 'src/platform/notifications.ts')), moduleType: 'js' };
      }
      if (id === join(root, '../modules/kilometr-widgets/index.ts')) {
        return { code: 'export * from ' + JSON.stringify(join(root, 'src/platform/widgets.ts')), moduleType: 'js' };
      }
    },
    transform(code: string, id: string) {
      if (id.includes('/node_modules/') || !id.endsWith('.ts')) return;
      const replaced = code.replace(/\bprocess\.env\.(EXPO_PUBLIC_[A-Z0-9_]+)\b/g, (_, name: string) =>
        process.env[name] === undefined ? 'undefined' : JSON.stringify(process.env[name]),
      );
      return replaced === code ? undefined : { code: replaced, map: null };
    },
  };
}
