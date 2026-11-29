// Downloads bus routes and stops around Mt. Lebanon from OpenStreetMap into data/bus.json
import { writeFile, readFile } from 'node:fs/promises';

const { bbox: B } = JSON.parse(await readFile('data/map.json', 'utf8'));
const b = `${B.s},${B.w},${B.n},${B.e}`;
const Q = `[out:json][timeout:180];
rel["route"="bus"](${b})->.r;
.r out tags;
way(r.r)(${b});
out geom;
node(r.r)(${b});
out;
rel(bw.r);`;
// second query: which ways belong to which route (member lists)
const Q2 = `[out:json][timeout:180];rel["route"="bus"](${b});out body;`;
const MIRRORS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
async function overpass(query) {
  for (let i = 0, wait = 5000; i < 12; i++, wait *= 1.4) {
    const url = MIRRORS[i % MIRRORS.length];
    try { const r = await fetch(url, { method: 'POST', headers: { 'User-Agent': 'mt-lebanon-map-personal', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) });
      if (r.ok) return r.json(); console.log(url, r.status); } catch (e) { console.log(url, e.message); }
    await new Promise(r => setTimeout(r, wait));
  }
  throw new Error('overpass failed');
}
const geo = await overpass(Q), rels = await overpass(Q2);
const round = v => Math.round(v * 1e6) / 1e6;
const ways = new Map(), nodes = new Map();
for (const el of geo.elements) {
  if (el.type === 'way' && el.geometry) ways.set(el.id, el.geometry.map(p => [round(p.lon), round(p.lat)]));
  if (el.type === 'node') nodes.set(el.id, { p: [round(el.lon), round(el.lat)], n: el.tags?.name || '', ref: el.tags?.ref || '' });
}
// group route variants (inbound/outbound) by route number
const routes = new Map(), stops = new Map();
for (const r of rels.elements) {
  const t = r.tags || {}, ref = t.ref || t.name || '?';
  const R = routes.get(ref) || { ref, name: '', network: t.network || t.operator || '', colour: t.colour || '', ways: new Set() };
  R.name = R.name || (t.name || '').replace(/^.*?:\s*/, '').replace(/\s*\((inbound|outbound)\)\s*$/i, '');
  for (const m of r.members) {
    if (m.type === 'way' && ways.has(m.ref)) R.ways.add(m.ref);
    if (m.type === 'node' && nodes.has(m.ref) && /stop|platform/.test(m.role)) {
      const s = nodes.get(m.ref), key = s.n || s.p.join(',');
      const S = stops.get(key) || { n: s.n || 'Bus stop', p: s.p, routes: new Set() }; S.routes.add(ref); stops.set(key, S);
    }
  }
  routes.set(ref, R);
}
// most stops aren't listed in the route data: take every mapped bus stop and match it to routes passing within 30 m
const stopQ = `[out:json][timeout:120];node["highway"="bus_stop"](${b});out;`;
const lat0 = (B.n + B.s) / 2, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540;
const segDist = (p, a, c) => { const px = p[0] * kx, py = p[1] * ky, ax = a[0] * kx, ay = a[1] * ky, cx = c[0] * kx, cy = c[1] * ky, dx = cx - ax, dy = cy - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(px - ax - t * dx, py - ay - t * dy); };
for (const el of (await overpass(stopQ)).elements) {
  const p = [round(el.lon), round(el.lat)], key = el.tags?.name || p.join(','), S = stops.get(key) || { n: el.tags?.name || 'Bus stop', p, routes: new Set() };
  for (const R of routes.values()) for (const id of R.ways) { const g = ways.get(id); let hit = false; for (let k = 1; k < g.length && !hit; k++) if (segDist(p, g[k - 1], g[k]) < 30) hit = true; if (hit) { S.routes.add(R.ref); break; } }
  for (const r of (el.tags?.route_ref || '').split(/[;,]/).map(s => s.trim()).filter(Boolean)) if (routes.has(r)) S.routes.add(r);
  if (S.routes.size) stops.set(key, S);
}
for (const R of routes.values()) R.name = R.name.replace(/^(PRT|Port Authority)\s+\S+\s+/i, '').replace(/^Mid Mon Valley Transit\s*/i, '');
const out = {
  source: 'OpenStreetMap bus route relations',
  routes: [...routes.values()].filter(r => r.ways.size).map(r => ({ ref: r.ref, name: r.name, network: r.network, colour: r.colour, lines: [...r.ways].map(id => ways.get(id)) })),
  stops: [...stops.values()].map(s => ({ n: s.n, p: s.p, routes: [...s.routes].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) }))
};
await writeFile('data/bus.json', JSON.stringify(out));
console.log('routes:', out.routes.map(r => `${r.ref} (${r.name}; ${r.lines.length} pieces)`).join(' | '));
console.log('stops:', out.stops.length);
