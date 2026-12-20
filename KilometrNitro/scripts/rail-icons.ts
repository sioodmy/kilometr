import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RAIL_ICON_SPECS, type RailIconSpec } from '../../src/services/railIconPaths';

// Nitro zamienia statyczne importy SVG na obrazy w czasie budowania aplikacji.
const dest = join(import.meta.dirname, '../src/assets/rail');
mkdirSync(dest, { recursive: true });
const icons = new Map<RailIconSpec, string>();
const imports: string[] = [];
const names: string[] = [];
for (const [agency, spec] of Object.entries(RAIL_ICON_SPECS) as [string, RailIconSpec][]) {
  let name = icons.get(spec);
  if (!name) {
    name = 'logo' + icons.size;
    icons.set(spec, name);
    const transform = spec.scale == null ? '' : ' transform="scale(' + spec.scale + ') translate(0 ' + (spec.translateY ?? 0) + ')"';
    const paths = spec.paths.map(d => '<path d="' + d + '"/>').join('');
    writeFileSync(join(dest, name + '.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 24 24"><g' + transform + '>' + paths + '</g></svg>');
    imports.push('import ' + name + " from './" + name + ".svg';");
  }
  names.push('  ' + JSON.stringify(agency) + ': ' + name);
}
writeFileSync(join(dest, 'index.ts'), imports.join('\n') + '\nexport const railLogos = {\n' + names.join(',\n') + '\n};\n');
