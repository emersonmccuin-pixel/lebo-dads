import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
export async function createPlaceCommunity(q,{MAP,X,Y,PLACES,body,send,fail,limited,onAHouse}) {
  await q(`CREATE TABLE IF NOT EXISTS community_places(id SERIAL PRIMARY KEY,user_id INT REFERENCES users(id) ON DELETE SET NULL,name TEXT NOT NULL,category TEXT NOT NULL,address TEXT NOT NULL DEFAULT '',website TEXT NOT NULL DEFAULT '',x DOUBLE PRECISION NOT NULL,y DOUBLE PRECISION NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`ALTER TABLE community_places ALTER COLUMN user_id DROP NOT NULL`).catch(() => {});
  await q(`CREATE TABLE IF NOT EXISTS place_ratings(place_key TEXT NOT NULL,user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,stars INT NOT NULL CHECK(stars BETWEEN 1 AND 5),PRIMARY KEY(place_key,user_id))`);
  await q(`CREATE TABLE IF NOT EXISTS favorite_places(place_key TEXT NOT NULL,user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(place_key,user_id))`);
  await q(`ALTER TABLE favorite_places ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT ''`);
  const clean=v=>String(v||'').trim(), norm=v=>clean(v).toLowerCase().replace(/[^a-z0-9]/g,''),catalog=new Map();
  function add(p){const key='map:'+createHash('sha256').update(norm(p.name)+':'+Math.round(p.x)+':'+Math.round(p.y)).digest('hex').slice(0,24); const row={...p,key};catalog.set(key,row);return row;}
  for(const p of (JSON.parse(await readFile('data/places.json','utf8'))).places) add({name:p.n,x:X(p.lon),y:Y(p.lat),category:p.c,address:p.a,website:p.w});
  for(const p of MAP.pois)if(p.n)add({name:p.n,x:X(p.p[0]),y:Y(p.p[1]),category:p.k});
  for(const a of MAP.areas)if(a.n || a.k==='playground'){const xs=a.g.map(p=>X(p[0])),ys=a.g.map(p=>Y(p[1]));add({name:a.n||'Playground',x:(Math.min(...xs)+Math.max(...xs))/2,y:(Math.min(...ys)+Math.max(...ys))/2,category:a.k||a.c});}
  for(const p of PLACES.values())add({name:p.label,x:p.x,y:p.y,category:'Place'});
  const out=r=>({key:'community:'+r.id,name:r.name,category:r.category,address:r.address,website:r.website,x:r.x,y:r.y,status:r.status});
  async function resolve(ref,uid){
    if(ref.key?.startsWith('community:')){const r=(await q(`SELECT * FROM community_places WHERE id=$1 AND (status='approved' OR (user_id=$2 AND status='pending'))`,[Number(ref.key.slice(10))||0,uid||0]))[0];return r?out(r):null;}
    if(ref.key)return catalog.get(ref.key)||null;
    const x=Number(ref.x),y=Number(ref.y),name=norm(ref.name);if(!Number.isFinite(x)||!Number.isFinite(y)||!name)return null;
    return [...catalog.values()].filter(p=>Math.hypot(p.x-x,p.y-y)<180&&(norm(p.name)===name || (/playground/.test(name)&&p.category==='playground'))).sort((a,b)=>Math.hypot(a.x-x,a.y-y)-Math.hypot(b.x-x,b.y-y))[0]||null;
  }
  async function summary(p,uid){const r=(await q(`SELECT round(avg(stars),1)::float AS average,count(*)::int AS count FROM place_ratings r JOIN users u ON u.id=r.user_id AND NOT u.banned WHERE place_key=$1`,[p.key]))[0];return {place:p,...r,mine:uid?(await q('SELECT stars FROM place_ratings WHERE place_key=$1 AND user_id=$2',[p.key,uid]))[0]?.stars||null:null,saved:uid?!!(await q('SELECT 1 FROM favorite_places WHERE place_key=$1 AND user_id=$2',[p.key,uid])).length:false};}
  return {resolve, async route(req,res,url,u){
    if(!url.startsWith('/api/places/'))return false;
    const m=req.method,uid=u?.id;
    if(url==='/api/places/community'&&m==='GET'){send(res,200,{places:(await q(`SELECT * FROM community_places WHERE status='approved' ORDER BY name`)).map(out)});return true;}
    if(url==='/api/places/details'&&m==='GET'){const ref=Object.fromEntries(new URL(req.url,'http://x').searchParams),p=await resolve(ref,uid);if(!p)fail(res,404,'This place is not available for ratings yet.');else send(res,200,await summary(p,uid));return true;}
    if(!u){fail(res,401,'Sign in to save, rate or add a place.');return true;}
    if(url==='/api/places/favorites'&&m==='GET'){const rows=await q('SELECT place_key,label FROM favorite_places WHERE user_id=$1',[uid]);const places=(await Promise.all(rows.map(async r=>{const p=await resolve({key:r.place_key},uid);return p?{...p,name:r.label||p.name}:null;}))).filter(Boolean);send(res,200,{places});return true;}
    if((url==='/api/places/rating'||url==='/api/places/favorite')&&m==='PUT'){
      if(limited(req,'place-feedback',60)){fail(res,429,'Please wait a minute before trying again.');return true;}
      const b=await body(req),p=await resolve(b,uid);if(!p || p.status==='pending'){fail(res,404,'Choose a published place.');return true;}
      if(url.endsWith('/rating')){if('comment' in b || 'body' in b || (b.stars!==null && (!Number.isInteger(b.stars)||b.stars<1||b.stars>5))){fail(res,400,'Choose 1 to 5 stars. Ratings do not include comments.');return true;}if(b.stars===null)await q('DELETE FROM place_ratings WHERE place_key=$1 AND user_id=$2',[p.key,uid]);else await q(`INSERT INTO place_ratings(place_key,user_id,stars) VALUES($1,$2,$3) ON CONFLICT(place_key,user_id) DO UPDATE SET stars=$3`,[p.key,uid,b.stars]);}
      else if(b.saved===true)await q('INSERT INTO favorite_places(place_key,user_id,label) VALUES($1,$2,$3) ON CONFLICT(place_key,user_id) DO UPDATE SET label=$3',[p.key,uid,clean(b.name||p.name).slice(0,100)]);else await q('DELETE FROM favorite_places WHERE place_key=$1 AND user_id=$2',[p.key,uid]);
      send(res,200,await summary(p,uid));return true;
    }
    if(url==='/api/places/submissions'&&m==='GET'){send(res,200,{places:(await q(`SELECT * FROM community_places WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100`,[uid])).map(out)});return true;}
    if(url==='/api/places/submissions'&&m==='POST'){
      if(limited(req,'place-submit',5)){fail(res,429,'You have added several places. Please try again in a minute.');return true;}
      const b=await body(req),name=clean(b.name).slice(0,100),address=clean(b.address).slice(0,200),website=clean(b.website).slice(0,500),category=b.category,x=b.x,y=b.y;
      if(name.length<3||!['Playground','Park or trail','Food & drink','Sports & games','Family activity','Other'].includes(category)||!Number.isFinite(x)||!Number.isFinite(y)||x<X(-80.4)||x>X(-79.8)||y<Y(40.6)||y>Y(40.1)){fail(res,400,'Add a name, category and a map location in the South Hills area.');return true;}
      if(website){try{const w=new URL(website);if(!['http:','https:'].includes(w.protocol)||w.username||w.password)throw Error();}catch{fail(res,400,'Use a full website address beginning with https://.');return true;}}
      const known=[...catalog.values()].find(p=>norm(p.name)===norm(name)&&Math.hypot(p.x-x,p.y-y)<250);
      const duplicate=(await q(`SELECT * FROM community_places WHERE lower(name)=lower($1) AND abs(x-$2)<250 AND abs(y-$3)<250 AND (status='approved' OR (status='pending' AND user_id=$4)) LIMIT 1`,[name,x,y,uid]))[0];
      if(known||duplicate){send(res,200,{duplicate:true,place:known||out(duplicate)});return true;}
      const r=(await q(`INSERT INTO community_places(user_id,name,category,address,website,x,y) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[uid,name,category,address,website,x,y]))[0];send(res,200,{place:out(r)});return true;
    }
    if(url==='/api/places/review'&&m==='GET'){if(!u.is_admin){fail(res,403,'Organizer access required.');return true;}const rows=await q(`SELECT * FROM community_places WHERE status='pending' ORDER BY created_at`);send(res,200,{places:rows.map(r=>({...out(r),duplicates:[...catalog.values()].filter(p=>norm(p.name)===norm(r.name)||Math.hypot(p.x-r.x,p.y-r.y)<70).slice(0,5)}))});return true;}
    if(url==='/api/places/review'&&m==='POST'){if(!u.is_admin){fail(res,403,'Organizer access required.');return true;}const b=await body(req);if(!['approved','rejected'].includes(b.status)){fail(res,400,'Choose approve or decline.');return true;}const r=(await q(`UPDATE community_places SET status=$2 WHERE id=$1 AND status='pending' RETURNING *`,[Number(b.id)||0,b.status]))[0];if(!r)fail(res,404,'Submission already reviewed or unavailable.');else send(res,200,{place:out(r)});return true;}
    fail(res,404,'Not found.');return true;
  }};
}
