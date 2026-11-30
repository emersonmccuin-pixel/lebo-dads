import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
const port=5193,base=`http://127.0.0.1:${port}`,root=new URL('../',import.meta.url);
const env={...process.env};
for(const k of ['DATABASE_URL','RAILWAY_ENVIRONMENT','RAILWAY_PROJECT_ID','RESEND_API_KEY','EMAIL_FROM','OPENAI_API_KEY','ANTHROPIC_API_KEY','GOOGLE_CLIENT_ID','ADMIN_EMAILS','ADMIN_CLAIM_CODE','HOME_KEY','VAPID_PUBLIC','VAPID_PRIVATE','NODE_OPTIONS']) delete env[k];
Object.assign(env,{DEV_LOGIN:'1',PORT:String(port),HOST:'127.0.0.1',APP_URL:base,UPLOAD_DIR:'tools/lifecycle-test-data',APP_NAME:'Lebo Dads - isolated lifecycle tests'});
try { await fetch(base+'/api/config'); throw Error('Refusing to reuse occupied test port'); } catch(e) {if(e.message==='Refusing to reuse occupied test port') throw e;}
const server=spawn(process.execPath,['serve.mjs'],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';server.stdout.on('data',b=>log+=b);server.stderr.on('data',b=>log+=b);
let checks=0;
const check=(condition,message)=>{assert.ok(condition,message);checks++;};
async function call(path,user,method='GET',body,expected=200){const r=await fetch(base+path,{method,headers:{'x-lebo':'1','content-type':'application/json',...(user?.cookie?{cookie:user.cookie}:{}),'x-forwarded-for':user?.ip||'127.0.0.1'},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await r.json();assert.equal(r.status,expected,`${method} ${path}: ${JSON.stringify(data)}`);return {...data,cookie:r.headers.get('set-cookie')?.split(';')[0]};}
async function login(name,invite){const r=await call('/api/auth/dev',null,'POST',{name,invite});return {id:r.me.id,cookie:r.cookie,ip:`127.0.0.${r.me.id+10}`};}
try{
 for(let i=0;i<120;i++){try{const c=await call('/api/config');if(c.devLogin&&c.appName===env.APP_NAME)break;}catch{} if(server.exitCode!==null)throw Error(log);if(i===119)throw Error('Startup timed out\n'+log);await new Promise(r=>setTimeout(r,500));}
 const a=await login('admin');const inv=await call('/api/invites',a,'POST',{});const b=await login('beta',inv.code),c=await login('charlie',inv.code);const ci=await call('/api/invites',c,'POST',{});const d=await login('outsider',ci.code);

 const map=JSON.parse(await readFile(new URL('../data/map.json',import.meta.url),'utf8')),bounds=map.bbox;
 const lat0=(bounds.n+bounds.s)/2,W=(bounds.e-bounds.w)*Math.cos(lat0*Math.PI/180)*111320,H=(bounds.n-bounds.s)*110540;
 const point=([lon,lat])=>({x:(lon-bounds.w)/(bounds.e-bounds.w)*W,y:(bounds.n-lat)/(bounds.n-bounds.s)*H});
 const poi=map.pois.find(p=>p.n),ref={name:poi.n,...point(poi.p)};
 let details=await call('/api/places/details?'+new URLSearchParams(ref),b);const key=details.place.key;
 check(details.count===0,'place starts unrated');
 await call('/api/places/rating',null,'PUT',{key,stars:5},401);
 await call('/api/places/rating',b,'PUT',{key,stars:5});details=await call('/api/places/rating',b,'PUT',{key,stars:3});check(details.count===1&&details.mine===3&&details.average===3,'rating changes replace prior vote');
 details=await call('/api/places/rating',c,'PUT',{key,stars:5});check(details.count===2&&details.average===4,'aggregate averages distinct members');
 await call('/api/places/rating',c,'PUT',{key,stars:6},400);await call('/api/places/rating',c,'PUT',{key,stars:4,comment:'No comments allowed'},400);
 details=await call('/api/places/rating',b,'PUT',{key,stars:null});check(details.count===1&&!details.mine,'rating removal works');
 await call('/api/places/favorite',b,'PUT',{key,saved:true});await call('/api/places/favorite',b,'PUT',{key,saved:true});check((await call('/api/places/favorites',b)).places.length===1,'favorites deduplicate');check(!(await call('/api/places/favorites',c)).places.length,'favorites are private');
 const b2=await login('beta');check((await call('/api/places/favorites',b2)).places.length===1,'favorites follow account across browsers');
 await call('/api/places/favorite',b,'PUT',{key,saved:false});check(!(await call('/api/places/favorites',b)).places.length,'favorite removal works');
 const submission={name:'LOCAL TEST community park',category:'Playground',website:'https://example.test/',address:'Public meeting spot',...point([-80.05,40.35])};
 await call('/api/places/submissions',null,'POST',submission,401);await call('/api/places/submissions',b,'POST',{...submission,website:'javascript:alert(1)'},400);
 const added=(await call('/api/places/submissions',b,'POST',submission)).place;
 check(!(await call('/api/places/community')).places.some(p=>p.key===added.key),'pending submission hidden from public map');check((await call('/api/places/submissions',b)).places.some(p=>p.key===added.key),'submitter can track status');check(!(await call('/api/places/submissions',c)).places.length,'submission history private');
 check((await call('/api/places/submissions',b,'POST',submission)).duplicate,'duplicate submissions do not create new place');
 await call('/api/places/details?'+new URLSearchParams({key:added.key}),c,'GET',undefined,404);
 await call('/api/places/review',b,'GET',undefined,403);await call('/api/places/review',b,'POST',{id:+added.key.slice(10),status:'approved'},403);
 check((await call('/api/places/review',a)).places.some(p=>p.key===added.key),'organizer can review pending submissions');
 await call('/api/places/review',a,'POST',{id:+added.key.slice(10),status:'approved'});
 check((await call('/api/places/community')).places.some(p=>p.key===added.key),'approved place appears publicly');
 details=await call('/api/places/rating',c,'PUT',{key:added.key,stars:4});check(details.mine===4,'approved community place can be rated');
 const plan=await call('/api/posts',c,'POST',{kind:'joinme',title:'Meet at new place',place:{key:added.key,x:9999,y:9999},visibility:'public'});check(Math.abs((await call(`/api/posts/${plan.id}`,c)).post.x-submission.x)<0.01,'approved place event uses canonical coordinates');
 const other=(await call('/api/places/submissions',c,'POST',{...submission,name:'LOCAL TEST declined place',x:submission.x+300})).place;
 await call('/api/places/review',a,'POST',{id:+other.key.slice(10),status:'rejected'});await call('/api/places/details?'+new URLSearchParams({key:other.key}),c,'GET',undefined,404);check(!(await call('/api/places/community')).places.some(p=>p.key===other.key),'declined places stay off map');
 await call('/api/playgrounds/fact',b,'POST',{spot:'Local Test Playground',item:'shade',has:true});let facts=await call('/api/playgrounds',b);check(facts.mine['Local Test Playground'].shade===true,'explicit playground yes saved');await call('/api/playgrounds/fact',b,'POST',{spot:'Local Test Playground',item:'shade',has:false});facts=await call('/api/playgrounds',b);check(facts.mine['Local Test Playground'].shade===false,'explicit playground no saved');await call('/api/playgrounds/fact',b,'POST',{spot:'Local Test Playground',item:'shade',has:null});facts=await call('/api/playgrounds',b);check(!facts.mine['Local Test Playground'],'not sure clears answer');
 console.log(`${checks} community place assertions passed.`);
}finally{server.kill();await mkdir(new URL('./lifecycle-test-data/',import.meta.url),{recursive:true});await writeFile(new URL('./lifecycle-test-data/community-server.log',import.meta.url),log);}
