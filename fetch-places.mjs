// Builds data/places.json from Overture Maps places (open data: overturemaps.org). The server also refreshes this by itself each month.
// Needs DuckDB:  npm i   then   node fetch-places.mjs [release]      Or regroup an earlier raw pull:  node fetch-places.mjs --raw raw.json [release]
import { readFile, writeFile } from 'node:fs/promises';
import { buildPlaces, pullOverture, latestRelease } from './places-build.mjs';

const args = process.argv.slice(2), rawAt = args.indexOf('--raw');
const { bbox: B } = JSON.parse(await readFile('data/map.json', 'utf8'));
let release = args.find(a => /^\d{4}-\d{2}-\d{2}\.\d+$/.test(a)), rows;
if (rawAt >= 0) rows = JSON.parse(await readFile(args[rawAt + 1], 'utf8'));
else { release = release || await latestRelease(); rows = await pullOverture(release, B); }
const out = buildPlaces(rows);
const counts = {}; for (const p of out) counts[p.g] = (counts[p.g] || 0) + 1;
await writeFile('data/places.json', JSON.stringify({ source: `Overture Maps Foundation places${release ? ' release ' + release : ''}`, places: out }));
console.log('wrote', out.length, 'places', counts, 'kid-friendly:', out.filter(p => p.k).length);
