import { readFile } from 'node:fs/promises';
import sharp from 'sharp';

const assets = new URL('../assets/', import.meta.url);
const size = 1024;
// Warstwa ma 108 dp, znak 54 dp. Cały znak mieści się w bezpiecznym kole o średnicy 66 dp.
const markSize = size / 2;
const padding = (size - markSize) / 2;
const transparent = { r: 0, g: 0, b: 0, alpha: 0 };

const logo = (await readFile(new URL('logo.svg', assets), 'utf8'))
  .replace('<g id="layer-background">', '<g id="layer-background" visibility="hidden">')
  .replace(
    '<g id="layer-mark"',
    '<defs><mask id="node-hole" maskUnits="userSpaceOnUse"><rect width="1024" height="1024" fill="white"/><circle cx="352" cy="512" r="50" fill="black"/></mask></defs><g mask="url(#node-hole)" id="layer-mark"',
  )
  .replace('<circle cx="352" cy="512" r="50" fill="#00a884"/>', '');

const foreground = await sharp(Buffer.from(logo))
  .trim()
  .resize(markSize, markSize, { fit: 'contain', background: transparent })
  .extend({ top: padding, bottom: padding, left: padding, right: padding, background: transparent })
  .png()
  .toBuffer();

await sharp(foreground).toFile(new URL('android-icon-foreground.png', assets).pathname);
// Android barwi maskę alfa. Otwór węzła i marginesy muszą pozostać przezroczyste.
const alpha = await sharp(foreground).extractChannel('alpha').toBuffer();
await sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
  .joinChannel(alpha)
  .png()
  .toFile(new URL('android-icon-monochrome.png', assets).pathname);
