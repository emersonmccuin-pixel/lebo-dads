// Turns Overture Maps place rows into the app's places list, and pulls those rows (DuckDB reads Overture's files on S3).
export const OVERTURE_SQL = (release, B) => {
  if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(String(release || ''))) throw new Error('Invalid Overture release format');
  for (const k of ['w', 'e', 's', 'n']) if (!Number.isFinite(B?.[k])) throw new Error('Invalid bounding box');
  return `SELECT id, names.primary AS name, basic_category AS basic, taxonomy.primary AS cat, taxonomy.hierarchy AS hier, confidence,
    websites, phones, socials, brand.names.primary AS brand, addresses, operating_status, ST_X(geometry) AS lon, ST_Y(geometry) AS lat
  FROM read_parquet('s3://overturemaps-us-west-2/release/${release}/theme=places/type=place/*', hive_partitioning=1)
  WHERE bbox.xmin BETWEEN ${B.w} AND ${B.e} AND bbox.ymin BETWEEN ${B.s} AND ${B.n}`;
};
export const latestRelease = async () => (await (await fetch('https://stac.overturemaps.org/catalog.json', { signal: AbortSignal.timeout(30e3) })).json()).latest;
export async function pullOverture(release, B, extDir) {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const inst = await DuckDBInstance.create(':memory:'), c = await inst.connect();
  try {
    if (extDir) await c.run(`SET extension_directory='${extDir.replace(/'/g, "''")}'; SET memory_limit='300MB'; SET threads=2;`);
    await c.run("INSTALL httpfs; LOAD httpfs; INSTALL spatial; LOAD spatial; SET s3_region='us-west-2';"); return (await c.runAndReadAll(OVERTURE_SQL(release, B))).getRowObjectsJson(); }
  finally { try { c.closeSync?.(); inst.closeSync?.(); } catch {} }
}

// everyday groups for dads, decided from Overture's category words; realtors, law firms, B2B and offices are left out
const T = re => toks => toks.some(t => re.test(t));
const COFFEE = /^(coffee|cafe|bakery|ice_cream|frozen_yogurt|dessert|donut|doughnut|tea_room|tea_house|bubble_tea|juice_bar|smoothie|candy|chocolat|bagel|cupcake|creamery|gelato|non_alcoholic_beverage_venue)/;
const DRINKS = /^(bar|pub|brewery|brewpub|winery|wine_bar|distillery|cocktail_bar|sports_bar|beer_bar|beer_garden|taproom|lounge|nightlife_venue|alcoholic_beverage_venue)$/;
const GROCERY = /^(food_and_beverage_store|grocery_store|convenience_store|supermarket|market|butcher|deli|farmers_market|liquor_store|beer_wine_and_spirits|specialty_food_store|international_grocery_store)/;
const OUTDOORS = /^(park|playground|dog_park|trail|nature_reserve|garden|botanical_garden|water_feature|picnic_area)$/;
const SVC = /^(personal_or_beauty_service|barber|hair_salon|beauty_salon|nail_salon|spa|massage|animal_or_pet_service|pet_groomer|veterinarian|laundry_service|dry_cleaning|shipping_or_delivery_service|printing_service|bank_or_credit_union|bank|credit_union|atm|vehicle_service|automotive_service|car_wash|fueling_station|gas_station|tailor|locksmith|rental_service|technical_service|home_service|house_cleaning|handyman|plumber|electrician|hvac|landscaping|photographer|family_service|event_or_party_service|wellness_service|post_office|auto_dealer|vehicle_dealer|vehicle_parts_store)/;
const SKIP = /^(real_estate|b2b|corporate_or_business_office|legal_service|attorney|law_firm|insurance|financial_advis|accountant|tax_|investment|manufacturer|supplier|industrial|storage_facility|telecommunications|environmental|design_service|media_service|building_or_construction|contractor|housing_or_property|staffing|consult|marketing|advertis|software|it_service|mortgage|loan|jail|prison|correctional|historic_site|cemetery|funeral|adult_entertainment|strip_club|smoke_shop|vape|tobacco)/;
const KIDS = /^(child|kid|toy|playground|day_care|daycare|preschool|nursery|summer_camp|camp|tutoring|pediatric|youth|dance|music_school|martial_arts|swimming|gymnastics|ice_cream|candy|arcade|trampoline|library|museum|party|bowling|skating|elementary_school|middle_school|learning_center|children)/;
function groupOf(r, toks) {
  const top = (r.hier || [])[0] || '', nm = r.name.toLowerCase();
  if (T(SKIP)(toks)) return null;
  if (top === 'food_and_drink') {
    if (T(DRINKS)(toks)) return 'drinks';
    if (T(COFFEE)(toks) || /ice cream|bakery|coffee|donut|candy|creamery|cupcake|\bcaf[eé]\b|espresso|gelato|bagel|paleteria/.test(nm)) return 'coffee';
    return 'eat';
  }
  if (T(OUTDOORS)(toks)) return 'outdoors';
  if (top === 'shopping') { if (T(GROCERY)(toks)) return 'grocery'; if (T(/^(pharmacy|drugstore)/)(toks)) return 'health'; if (T(SVC)(toks)) return 'services'; return 'shops'; }
  if (top === 'sports_and_recreation') return 'fitness';
  if (top === 'arts_and_entertainment' || T(/^(museum|library|movie_theater)$/)(toks)) return 'fun';
  if (top === 'health_care') return 'health';
  if (top === 'community_and_government' || top === 'education' || T(/^(place_of_worship|religious_organization)$/)(toks)) return 'community';
  if (top === 'services_and_business' && toks.includes('financial_service') && !T(/^(bank|credit_union|atm)/)(toks)) return null;
  if (top === 'lifestyle_services' || top === 'travel_and_transportation' || top === 'services_and_business') return T(SVC)(toks) ? 'services' : null;
  return null;
}
const pretty = s => String(s || '').replace(/_/g, ' ').replace(/\bor\b/g, '/').replace(/^./, c => c.toUpperCase());
const phoneFmt = p => { const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : ''; };
export function buildPlaces(rows) {
const out = [], seen = new Set();
for (const r of rows) {
  if (!r.name || r.operating_status === "permanently_closed" || r.confidence < .5 || /out of business|permanently closed|\bclosed\b/i.test(r.name)) continue;
  const toks = [...new Set([r.basic, r.cat, ...(r.hier || [])].filter(Boolean))], g = groupOf(r, toks); if (!g) continue;
  const dup = r.name.toLowerCase().replace(/[^a-z0-9]/g, '') + '|' + (+r.lat).toFixed(2) + (+r.lon).toFixed(2); if (seen.has(dup)) continue; seen.add(dup);
  const a = r.addresses?.[0];
  out.push({ n: r.name.replace(/^\\+/, '').trim(), g, c: pretty(r.basic || r.cat), a: a?.freeform || '', w: r.websites?.[0] || '', p: phoneFmt(r.phones?.[0]),
    s: (r.socials || []).find(x => /facebook|instagram/.test(x)) || '', k: T(KIDS)(toks) || /\b(kids?|children|child|toys?|tots?)\b/i.test(r.name) ? 1 : 0,
    ...(r.brand ? { b: 1 } : {}), lon: +(+r.lon).toFixed(6), lat: +(+r.lat).toFixed(6) });
}
out.sort((a, b) => a.n.localeCompare(b.n));
return out;
}
