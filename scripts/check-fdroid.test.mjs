import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(path, 'utf8');
test('metadane sklepu mają poprawne długości, ikonę 512 px i prawdziwe zrzuty ekranu', () => {
  for (const locale of ['pl-PL', 'en-US']) {
    const root = `fastlane/metadata/android/${locale}`;
    assert.equal(read(`${root}/title.txt`).trim(), 'Kilometr');
    assert([...read(`${root}/short_description.txt`).trim()].length <= 80);
    assert([...read(`${root}/full_description.txt`).trim()].length <= 4000);
    for (const file of ['title.txt', 'short_description.txt', 'full_description.txt']) {
      assert.doesNotMatch(read(`${root}/${file}`), /\u2014/);
    }
    const icon = readFileSync(`${root}/images/icon.png`);
    assert.equal(icon.readUInt32BE(16), 512);
    assert.equal(icon.readUInt32BE(20), 512);
    for (const [index, source] of ['home', 'routes', 'trip'].entries()) {
      assert.deepEqual(
        readFileSync(`${root}/images/phoneScreenshots/${index + 1}.png`),
        readFileSync(`docs/screenshots/${source}.png`),
      );
    }
  }
});
