import { mkdirSync, writeFileSync } from 'node:fs';

for (const locale of ['pl', 'en', 'de', 'uk']) {
  const native = await Bun.file(`../src/i18n/native/${locale}.json`).json();
  const directory = `ios/NitroUI/${locale}.lproj`;
  mkdirSync(directory, { recursive: true });
  const key = 'NSLocationWhenInUseUsageDescription';
  writeFileSync(`${directory}/InfoPlist.strings`, `"${key}" = ${JSON.stringify(native.ios[key])};\n`);
}
