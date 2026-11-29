// Fetches elevation tiles + OpenStreetMap features for Mt. Lebanon into ./data
import { writeFile, mkdir } from 'node:fs/promises';

const BBOX = { s: 40.347, w: -80.089, n: 40.406, e: -80.014 };
const Z = 14;
const UA = { 'User-Agent': 'mt-lebanon-map-personal' };

const lon2x = lon => (lon + 180) / 360 * 2 ** Z;
const lat2y = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** Z; };

async function tiles() {
  await mkdir('data/tiles', { recursive: true });
  const x0 = Math.floor(lon2x(BBOX.w)), x1 = Math.floor(lon2x(BBOX.e));
  const y0 = Math.floor(lat2y(BBOX.n)), y1 = Math.floor(lat2y(BBOX.s));
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`, { headers: UA });
    if (!r.ok) throw new Error(`tile ${x}/${y}: ${r.status}`);
    await writeFile(`data/tiles/${x}_${y}.png`, Buffer.from(await r.arrayBuffer()));
  }
  return { z: Z, x0, x1, y0, y1 };
}

const b = `${BBOX.s},${BBOX.w},${BBOX.n},${BBOX.e}`;
const Q = `[out:json][timeout:120];
area(3600188058)->.t;
(
  rel(188058);
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"](${b});
  way["highway"~"^(footway|path|steps|cycleway|pedestrian|track|bridleway)$"](${b});
  way["railway"~"^(light_rail|tram|rail)$"](${b});
  nwr["leisure"~"^(park|playground|nature_reserve|golf_course|swimming_pool|sports_centre|ice_rink|dog_park|garden|pitch|recreation_ground)$"](area.t);
  nwr["landuse"~"^(recreation_ground|cemetery|forest)$"](area.t);
  nwr["natural"="wood"](area.t);
  nwr["shop"]["name"](area.t);
  nwr["amenity"~"^(cafe|restaurant|bar|pub|ice_cream|fast_food|bakery|marketplace|cinema|theatre|arts_centre)$"]["name"](area.t);
  nwr["craft"]["name"](area.t);
  nwr["amenity"~"^(school|library|kindergarten|community_centre|childcare)$"](area.t);
  nwr["railway"="tram_stop"](${b});
  node["place"~"^(neighbourhood|suburb|quarter)$"](area.t);
  rel["historic"="district"](area.t);
  nwr["public_transport"="station"](${b});
);
out geom;`;

const MIRRORS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
async function osm(query = Q) {
  for (let i = 0, wait = 5000; i < 12; i++, wait *= 1.4) {
    const url = MIRRORS[i % MIRRORS.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) });
      if (r.ok) return r.json();
      console.log(url, r.status);
    } catch (e) { console.log(url, e.message); }
    await new Promise(r => setTimeout(r, wait));
  }
  throw new Error('all overpass attempts failed');
}

const t = await tiles();
const o = await osm();
const round = v => Math.round(v * 1e6) / 1e6;
const pts = g => g.map(p => [round(p.lon), round(p.lat)]);
const out = { bbox: BBOX, tiles: t, boundary: [], roads: [], paths: [], rail: [], areas: [], pois: [], hoods: [], historic: [] };

const cat = tg => {
  if (tg.shop || tg.craft || /^(cafe|restaurant|bar|pub|ice_cream|fast_food|bakery|marketplace|cinema|theatre|arts_centre)$/.test(tg.amenity)) return 'shop';
  if (/^(school|library|kindergarten|community_centre|childcare)$/.test(tg.amenity) || tg.leisure === 'playground' || tg.leisure === 'swimming_pool' || tg.leisure === 'ice_rink') return 'family';
  if (tg.leisure || tg.landuse || tg.natural) return 'park';
  return null;
};
const center = el => el.center ? [el.center.lon, el.center.lat]
  : el.lat ? [el.lon, el.lat]
  : el.bounds ? [(el.bounds.minlon + el.bounds.maxlon) / 2, (el.bounds.minlat + el.bounds.maxlat) / 2] : null;

for (const el of o.elements) {
  const tg = el.tags || {};
  if (el.type === 'relation' && el.id === 188058) {
    out.boundary = el.members.filter(m => m.type === 'way' && m.geometry).map(m => pts(m.geometry));
    continue;
  }
  if (el.type === 'way' && tg.highway && el.geometry) {
    const isPath = /^(footway|path|steps|cycleway|pedestrian|track|bridleway)$/.test(tg.highway);
    if (isPath && tg.footway === 'access_aisle') continue;
    if (isPath) { out.paths.push({ k: /^(sidewalk|crossing)$/.test(tg.footway) ? 'sidewalk' : tg.highway, n: tg.name || '', g: pts(el.geometry) }); continue; }
    const major = /^(motorway|trunk|primary|secondary)/.test(tg.highway);
    // sidewalk info on the street itself: 1 = has sidewalk(s) drawn on the road, 2 = sidewalks mapped separately, 0 = none/unknown
    const sw = [tg.sidewalk, tg['sidewalk:both'], tg['sidewalk:left'], tg['sidewalk:right']].filter(Boolean).join(' ');
    out.roads.push({ m: major ? 2 : tg.highway.startsWith('tertiary') ? 1 : 0, n: tg.name || '', g: pts(el.geometry),
      sw: /separate/.test(sw) ? 2 : /both|left|right|yes/.test(sw) ? 1 : 0, mw: /^motorway/.test(tg.highway) || tg.foot === 'no' ? 1 : 0 });
    continue;
  }
  if (el.type === 'node' && tg.place && tg.name) { out.hoods.push({ n: tg.name, p: [round(el.lon), round(el.lat)] }); continue; }
  if (el.type === 'relation' && tg.historic === 'district' && el.members) { out.historic.push({ n: tg.name, g: el.members.filter(m => m.type === 'way' && m.role !== 'inner' && m.geometry).map(m => pts(m.geometry)) }); continue; }
  if (el.type === 'way' && tg.railway && el.geometry) { out.rail.push({ n: tg.name || '', g: pts(el.geometry) }); continue; }
  const c = cat(tg);
  if (c) {
    const kind = tg.shop || tg.craft || tg.amenity || tg.leisure || tg.landuse || tg.natural;
    if (el.type === 'way' && el.geometry && el.geometry.length > 3 && (c === 'park' || tg.leisure)) {
      out.areas.push({ c, k: kind, n: tg.name || '', g: pts(el.geometry) });
    } else if (el.type === 'relation' && el.members && c === 'park') {
      for (const m of el.members) if (m.role === 'outer' && m.geometry) out.areas.push({ c, k: kind, n: tg.name || '', g: pts(m.geometry) });
    }
    const p = center(el);
    if (p && (tg.name || c === 'family')) out.pois.push({ c, k: kind, n: tg.name || '', p: [round(p[0]), round(p[1])],
      a: [tg['addr:housenumber'], tg['addr:street']].filter(Boolean).join(' '), w: tg.website || tg['contact:website'] || '' });
    continue;
  }
  if ((tg.railway === 'tram_stop' || tg.public_transport === 'station') && tg.name) {
    const p = center(el); if (p) out.pois.push({ c: 'transit', k: 'stop', n: tg.name, p: [round(p[0]), round(p[1])], a: '', w: '' });
  }
}

// de-dupe POIs by name+category (same place mapped as node and area)
const seen = new Set();
out.pois = out.pois.filter(p => { const k = p.c + '|' + (p.n || p.p.join()); if (seen.has(k)) return false; seen.add(k); return true; });

await writeFile('data/map.json', JSON.stringify(out));

// buildings + stand-alone address points (for the 3D houses and address search)
const bq = `[out:json][timeout:180];area(3600188058)->.t;(way["building"](area.t);node["addr:housenumber"](area.t););out geom;`;
const bo = await osm(bq);
const bld = [], addrs = [];
const addrOf = tg => tg['addr:housenumber'] && tg['addr:street'] ? `${tg['addr:housenumber']} ${tg['addr:street']}` : '';
for (const el of bo.elements) {
  const tg = el.tags || {};
  if (el.type === 'way' && el.geometry) {
    const lv = parseFloat(tg['building:levels']) || 0, ht = parseFloat(tg.height) || 0;
    bld.push({ g: pts(el.geometry).slice(0, -1), a: addrOf(tg), h: ht || (lv ? lv * 3.2 + 1.5 : 0), n: tg.name || '' });
  } else if (el.type === 'node' && addrOf(tg)) addrs.push({ a: addrOf(tg), p: [round(el.lon), round(el.lat)] });
}
await writeFile('data/buildings.json', JSON.stringify({ b: bld, a: addrs }));
console.log('buildings', bld.length, 'with address', bld.filter(b => b.a).length, 'address points', addrs.length);
const count = a => a.reduce((m, x) => (m[x.c] = (m[x.c] || 0) + 1, m), {});
console.log('tiles', t, '\nroads', out.roads.length, 'paths', out.paths.length, 'rail', out.rail.length, 'boundary parts', out.boundary.length);
console.log('areas', count(out.areas), 'pois', count(out.pois));
