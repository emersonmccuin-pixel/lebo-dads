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
 await call('/api/me',b,'PATCH',{discoverable:true,alsoHoods:['Beverly Heights']});check((await call('/api/people?hood=Beverly%20Heights',a)).people.some(p=>p.id===b.id),'neighborhood discovery works without a home');
 const setup=await call('/api/me',b,'PATCH',{onboarded:true});check(setup.me.onboarded&&setup.me.home===null,'onboarding finishes without an address');
 const returning=await login('beta');const returningMe=(await call('/api/me',returning)).me;check(returningMe.home===null&&returningMe.alsoHoods.includes('Beverly Heights'),'neighborhood persists after fresh sign-in without an address');
 const neighborhoodThread=await call('/api/board',returning,'POST',{cat:'question',title:'Address-free neighborhood question',body:'Local test',hood:'Beverly Heights',showHood:true});
 check((await call('/api/board?hood=Beverly%20Heights',a)).threads.some(t=>t.id===neighborhoodThread.id&&t.hood==='Beverly Heights'),'neighborhood Board posts work without an address');
 const map=JSON.parse(await readFile(new URL('../data/map.json',import.meta.url),'utf8')),key=map.pois.find(p=>p.n).n;
 const draft={kind:'event',title:'Selected friends park meetup',body:'Meet by the swings',place:{key},visibility:'selected',recipientIds:[b.id],startsAt:new Date(Date.now()+3600e3).toISOString(),endsAt:new Date(Date.now()+7200e3).toISOString()};
 const featured=JSON.parse(await readFile(new URL('../data/destinations-v2.json',import.meta.url),'utf8'));
 for(const destination of featured.items)for(const point of destination.points){const fixture={...a,ip:'127.1.'+featured.items.indexOf(destination)+'.'+(destination.points.indexOf(point)+1)};const plan=await call('/api/posts',fixture,'POST',{...draft,visibility:'public',place:{key:point.key,x:999999,y:999999}});const details=await call(`/api/posts/${plan.id}`,a);check(details.post.place===point.label&&details.post.x!==999999,'regional place key resolves authoritative meeting point: '+point.key);await call(`/api/posts/${plan.id}/cancel`,a,'POST',{});}
 await call('/api/posts',a,'POST',{...draft,place:{key:'regional:fake',x:999999,y:999999,label:'Outside'}},400);
 const created=await call('/api/posts',a,'POST',draft);const id=created.id;
 let detail=await call(`/api/posts/${id}`,b);check(detail.post.title===draft.title&&detail.post.body===draft.body,'selected recipient sees complete detail');check(!('recipientIds' in detail.post)&&detail.recipients.length===0,'recipient list private to host');
 detail=await call(`/api/posts/${id}`,a);check(detail.post.recipientIds.includes(b.id),'host receives recipients');
 for(const suffix of ['', '/comments','/rsvp','/mute']) await call(`/api/posts/${id}${suffix}`,d,suffix?'POST':'GET',suffix?{body:'bad',going:true,muted:true}:undefined,404);
 check(!(await call('/api/posts',c)).posts.some(p=>p.id===id),'unselected friend cannot discover plan');
 check(!(await call(`/api/people/${a.id}`,c)).profile.plans.some(p=>p.id===id),'profile teaser respects selected audience');
 await call(`/api/posts/${id}/share-board`,a,'POST',{},400);
 await call(`/api/posts/${id}/rsvp`,b,'POST',{going:true});await call(`/api/posts/${id}/rsvp`,b,'POST',{going:true});detail=await call(`/api/posts/${id}`,a);check(detail.participants.filter(p=>p.id===b.id).length===1,'repeated join is idempotent');
 check((await call('/api/my-plans',b)).posts.some(p=>p.id===id&&p.imGoing),'joined plan in My plans');
 const comment=await call(`/api/posts/${id}/comments`,b,'POST',{body:'Bringing a soccer ball'});check((await call(`/api/posts/${id}`,a)).comments.some(x=>x.id===comment.id),'discussion visible');
 await call(`/api/posts/${id}/mute`,b,'POST',{muted:true});check((await call(`/api/posts/${id}`,b)).muted,'discussion mute persisted');
 await call(`/api/posts/${id}/comments/${comment.id}/report`,a,'POST',{reason:'Test report'});await call('/api/admin/remove-comment',d,'POST',{commentId:comment.id},404);await call('/api/admin/remove-comment',a,'POST',{commentId:comment.id});check((await call('/api/admin/reports',a)).reports.some(r=>r.post_comment_id===comment.id&&r.message_text==='Bringing a soccer ball'),'organizer receives only reported comment snapshot');check(!(await call(`/api/posts/${id}`,b)).comments.length,'host can moderate comment');
 await call(`/api/posts/${id}`,b,'PATCH',{title:'Unauthorized'},403);
 await call(`/api/posts/${id}`,a,'PATCH',{title:'Updated meetup',recipientIds:[c.id]});await call(`/api/posts/${id}`,b,'GET',undefined,404);check(!(await call('/api/my-plans',b)).posts.some(p=>p.id===id),'removed recipient loses joined-plan access');
 check(!(await call('/api/notifications',b)).items.some(n=>n.link.post===id),'stale notifications cannot leak narrowed plan');
 await call(`/api/posts/${id}/rsvp`,c,'POST',{going:true});await call(`/api/posts/${id}/cancel`,a,'POST',{reason:'Rain'});detail=await call(`/api/posts/${id}`,c);check(detail.post.cancelled&&detail.post.cancelReason==='Rain','cancellation retained');await call(`/api/posts/${id}/rsvp`,c,'POST',{going:true},409);await call(`/api/posts/${id}/rsvp`,c,'POST',{going:false});check((await call('/api/my-plans',a)).posts.some(p=>p.id===id&&p.cancelled),'host can retrieve canceled plan');
 await call('/api/posts',a,'POST',{...draft,recipientIds:[d.id]},400);await call('/api/posts',a,'POST',{...draft,place:{x:null,y:null,label:'Bad pin'}},400);
 const bounds=map.bbox,lat0=(bounds.n+bounds.s)/2,W=(bounds.e-bounds.w)*Math.cos(lat0*Math.PI/180)*111320,H=(bounds.n-bounds.s)*110540;
 const point=([lon,lat])=>({x:(lon-bounds.w)/(bounds.e-bounds.w)*W,y:(bounds.n-lat)/(bounds.n-bounds.s)*H});
 const buildings=JSON.parse(await readFile(new URL('../data/buildings.json',import.meta.url),'utf8'));const house=buildings.b.find(x=>x.a&&x.g.length>3),hp=point([house.g.reduce((n,p)=>n+p[0],0)/house.g.length,house.g.reduce((n,p)=>n+p[1],0)/house.g.length]);
 await call('/api/posts',a,'POST',{...draft,visibility:'public',place:{...hp,label:'House pin test'}},400);check(true,'house pin still rejected for public plan');
 await call('/api/posts',a,'POST',{...draft,visibility:'public',place:{x:-1,y:100,label:'Outside'}},400);check(true,'outside map pin rejected');
 const publicPlan=await call('/api/posts',a,'POST',{...draft,title:'Public plan',visibility:'public',repeatWeeks:2});check(publicPlan.ids.length===2,'weekly repeat creates finite occurrences');
 const share=await call(`/api/posts/${publicPlan.id}/share-board`,a,'POST',{});check((await call(`/api/board/${share.threadId}`,d)).thread.postId===publicPlan.id,'public share references same event');await call(`/api/board/${share.threadId}/replies`,b,'POST',{body:'Duplicate discussion'},409);check(true,'Board share directs discussion to event');
 await call(`/api/posts/${publicPlan.id}`,a,'PATCH',{visibility:'selected',recipientIds:[b.id]});await call(`/api/board/${share.threadId}`,d,'GET',undefined,404);check(true,'public Board share removed when privacy narrows');
 const saved={id:'library-test',title:'Public library activity',start:draft.startsAt,end:draft.endsAt,url:'https://example.test/event',goers:[{secret:'no'}]};await call('/api/saved-events',a,'PUT',{events:[saved]});const savedAgain=await call('/api/saved-events',a);check(savedAgain.events.length===1&&!savedAgain.events[0].goers,'saved public snapshots sanitized');
 const a2=await login('admin');check((await call('/api/saved-events',a2)).events[0].id===saved.id,'saved events follow account across sessions');
 const thread=await call('/api/board',a,'POST',{cat:'question',title:'Test Board question',body:'Original'});await call(`/api/board/${thread.id}`,a,'PATCH',{title:'Edited question',body:'Changed details'});check((await call(`/api/board/${thread.id}`,a)).thread.editedAt,'thread edit recorded');
 await call(`/api/board/${thread.id}/replies`,b,'POST',{body:'Original reply'});let tr=await call(`/api/board/${thread.id}`,a);const rid=tr.replies[0].id;await call(`/api/board/replies/${rid}`,a,'PATCH',{body:'Wrong author'},403);await call(`/api/board/replies/${rid}`,b,'PATCH',{body:'Edited reply'});check((await call(`/api/board/${thread.id}`,a)).replies[0].editedAt,'reply edit recorded');
 const convo=await call('/api/dm/start',a,'POST',{userId:b.id});await call(`/api/dm/${convo.id}`,a,'POST',{body:'Test message one'});await call(`/api/dm/${convo.id}`,a,'POST',{body:'Test message two'});let dm=await call(`/api/dm/${convo.id}`,b);const older=await call(`/api/dm/${convo.id}?before=${dm.messages[1].id}`,b);check(older.messages.length===1&&older.messages[0].body==='Test message one','message before cursor works');
 check('hasMore' in (await call('/api/dm?offset=0',a))&&'hasMore' in (await call('/api/board?offset=0',a)),'list pagination contracts present');
 await call('/api/report',c,'POST',{postId:publicPlan.ids[1],reason:'Test plan moderation'});await call('/api/admin/cancel-plan',a,'POST',{postId:publicPlan.ids[1]});check((await call(`/api/posts/${publicPlan.ids[1]}`,c)).post.cancelled,'reported-plan organizer cancellation');

 await call('/api/me',c,'PATCH',{alsoHoods:['Beverly Heights']});
 const neighborhoodPlan=await call('/api/posts',b,'POST',{...draft,visibility:'neighborhoods',neighborhoods:['Beverly Heights']});
 check((await call(`/api/posts/${neighborhoodPlan.id}`,c)).post.neighborhoods.includes('Beverly Heights'),'neighborhood audience admits matching profile without home');
 check((await call('/api/posts',c)).posts.some(p=>p.id===neighborhoodPlan.id),'neighborhood plan appears in matching member feed');
 for(const suffix of ['', '/comments','/rsvp']) await call(`/api/posts/${neighborhoodPlan.id}${suffix}`,d,suffix?'POST':'GET',suffix?{body:'Not invited',going:true}:undefined,404);
 check(!(await call('/api/posts',d)).posts.some(p=>p.id===neighborhoodPlan.id),'other neighborhoods cannot discover plan');
 await call(`/api/posts/${neighborhoodPlan.id}/share-board`,b,'POST',{},400);
 await call('/api/posts',d,'POST',{...draft,visibility:'neighborhoods',neighborhoods:['Beverly Heights']},400);
 await call('/api/posts',d,'POST',{...draft,visibility:'neighborhoods'},400);
 await call('/api/me',c,'PATCH',{alsoHoods:[]});await call(`/api/posts/${neighborhoodPlan.id}`,c,'GET',undefined,404);check(true,'leaving a neighborhood revokes event access');
 await call(`/api/posts/${neighborhoodPlan.id}`,b,'PATCH',{title:'Updated neighborhood plan'});check((await call(`/api/posts/${neighborhoodPlan.id}`,b)).post.neighborhoods[0]==='Beverly Heights','editing preserves neighborhood audience');
 await call(`/api/posts/${neighborhoodPlan.id}`,b,'PATCH',{visibility:'public'});check((await call(`/api/posts/${neighborhoodPlan.id}`,d)).post.neighborhoods.length===0,'changing audience clears stored neighborhoods');
 await call('/api/block',b,'POST',{userId:a.id});await call(`/api/posts/${publicPlan.id}`,b,'GET',undefined,404);check(!(await call('/api/posts',b)).posts.some(p=>p.author.id===a.id),'blocking excludes selected/public posts');
 console.log(`${checks} assertions passed; selected audience denial, lifecycle, moderation, cancellation, repeat, cross-browser saves, Board edits and pagination tested.`);
}finally{server.kill();await mkdir(new URL('./lifecycle-test-data/',import.meta.url),{recursive:true});await writeFile(new URL('./lifecycle-test-data/server.log',import.meta.url),log);}

