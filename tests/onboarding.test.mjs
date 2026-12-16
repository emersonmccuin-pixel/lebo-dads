import {RECOMMENDED_PREFS} from '../server/notification-preferences.mjs';
import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
const port=5200,base=`http://127.0.0.1:${port}`,root=new URL('../',import.meta.url);
const env={...process.env};
for(const k of ['DATABASE_URL','RAILWAY_ENVIRONMENT_ID','RAILWAY_ENVIRONMENT','RAILWAY_PROJECT_ID','RESEND_API_KEY','EMAIL_FROM','OPENAI_API_KEY','ANTHROPIC_API_KEY','GOOGLE_CLIENT_ID','ADMIN_EMAILS','ADMIN_CLAIM_CODE','HOME_KEY','VAPID_PUBLIC','VAPID_PRIVATE','NODE_OPTIONS']) delete env[k];
Object.assign(env,{DEV_LOGIN:'1',PORT:String(port),HOST:'127.0.0.1',APP_URL:base,UPLOAD_DIR:'tools/lifecycle-test-data',APP_NAME:'Lebo Dads - isolated lifecycle tests'});
try { await fetch(base+'/api/config'); throw Error('Refusing to reuse occupied test port'); } catch(e) {if(e.message==='Refusing to reuse occupied test port') throw e;}
const server=spawn(process.execPath,['serve.mjs'],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';server.stdout.on('data',b=>log+=b);server.stderr.on('data',b=>log+=b);
let checks=0;
const check=(condition,message)=>{assert.ok(condition,message);checks++;};
async function call(path,user,method='GET',body,expected=200){const r=await fetch(base+path,{method,headers:{'x-lebo':'1','content-type':'application/json',...(user?.cookie?{cookie:user.cookie}:{}),'x-forwarded-for':user?.ip||'127.0.0.1'},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await r.json();assert.equal(r.status,expected,`${method} ${path}: ${JSON.stringify(data)}`);return {...data,cookie:r.headers.get('set-cookie')?.split(';')[0]};}
async function login(name,invite){const r=await call('/api/auth/dev',null,'POST',{name,invite});return {id:r.me.id,cookie:r.cookie,ip:`127.0.0.${r.me.id+10}`};}
try{
 for(let i=0;i<120;i++){try{const c=await call('/api/config');if(c.devLogin&&c.appName===env.APP_NAME)break;}catch{}if(server.exitCode!==null)throw Error(log);if(i===119)throw Error(log);await new Promise(r=>setTimeout(r,100));}
 const a=await login('admin');const inv=await call('/api/invites',a,'POST',{});const b=await login('new-neighbor',inv.code);
 const settings=await call('/api/notifications/settings',b);assert.deepEqual(settings.prefs,RECOMMENDED_PREFS);
 let me=(await call('/api/me',b)).me;
 assert.equal(me.inviter.id,a.id);assert.deepEqual(Object.keys(me.inviter).sort(),['avatar','id','name']);assert.equal(me.checklist.hello,false);
 const dm=await call('/api/dm/start',b,'POST',{userId:a.id});assert.equal((await call('/api/me',b)).me.checklist.hello,false);
 await call('/api/dm/'+dm.id,b,'POST',{body:'Hello neighbor'});assert.equal((await call('/api/me',b)).me.checklist.hello,true);
 me=(await call('/api/me',b,'PATCH',{alsoHoods:['South Park Twp.'],onboarded:true,checklistDismissed:true})).me;
 assert.deepEqual(me.alsoHoods,['South Park Twp.']);assert.equal(me.onboarded,true);assert.equal(me.checklist.dismissed,true);
 // Two onboarded accounts can still have an empty directory. Check both viewpoints.
 const listed=async(viewer,id)=>(await call('/api/people',viewer)).people.some(p=>p.id===id);
 await call('/api/me',b,'PATCH',{discoverable:false});
 assert.equal(await listed(a,b.id),false,'a hidden invitee stays out of search');
 await call('/api/me',b,'PATCH',{discoverable:true});
 assert.equal(await listed(a,b.id),true,'the organizer sees the opted-in invitee');
 assert.equal(await listed(b,b.id),false,'people never see themselves in search');
 await call('/api/me',b,'PATCH',{discoverable:me.discoverable});
 console.log('Verified directory visibility with an organizer and an invited account.');
 const thread=await call('/api/board',a,'POST',{cat:'question',title:'Local onboarding test',body:'In-app notification check',visibility:'members'});
 let inbox;for(let i=0;i<30;i++){inbox=await call('/api/notifications',b);if(inbox.items.some(n=>n.link.thread===thread.id))break;await new Promise(r=>setTimeout(r,50));}
 assert.ok(inbox.items.some(n=>n.link.thread===thread.id),'broad push off preserves eligible in-app notifications');
 await call('/api/notifications/settings',b,'PATCH',{prefs:{pushBoard:true,quietStart:22,quietEnd:9,dm:'friends'}});
 const b2=await login('new-neighbor');const p=(await call('/api/notifications/settings',b2)).prefs;
 assert.equal(p.pushBoard,true);assert.equal(p.quietStart,22);assert.equal(p.dm,'friends');assert.equal((await call('/api/me',b2)).me.checklist.dismissed,true);
 await call('/api/notifications/settings',b2,'PATCH',{prefs:{quietStart:99}});assert.equal((await call('/api/notifications/settings',b2)).prefs.quietStart,22);
 // Friends outside the neighborhood cannot read a local question.
 await call('/api/me',a,'PATCH',{primaryHood:'Sunset Hills'});
 const local=await call('/api/board',a,'POST',{cat:'question',title:'Walking group?',visibility:'area',hood:'Sunset Hills'});
 await call('/api/board/'+local.id,b2,'GET',undefined,404);
 await call('/api/me',b2,'PATCH',{alsoHoods:['Sunset Hills']});
 await call('/api/board/'+local.id,b2);
 const c=await login('also-invited',inv.code);
 const plan=await call('/api/posts',a,'POST',{kind:'joinme',title:'Playground',place:{label:'By the slide',x:4000,y:4000},visibility:'selected',recipientIds:[b.id,c.id]});
 const path='/api/posts/'+plan.id;
 assert.equal((await call('/api/my-plans',b2)).posts.find(r=>r.id===plan.id).invitation,'pending');
 assert.equal((await call('/api/me',c)).me.profileVis,'friends');
 const chat=path+'/comments';
 await call(chat,a,'POST',{body:'Before joining'});
 await call(chat,b2,'POST',{body:'Not a member'},403);
 assert.deepEqual((await call(path,b2)).comments,[]);
 const point={x:4001,y:4002,accuracy:5};
 await call(path+'/arrival',b2,'POST',point,403);
 await call(path+'/rsvp',b2,'POST',{going:true});
 assert.deepEqual((await call(path,b2)).comments,[]);
 await call(chat,b2,'POST',{body:'On my way'});
 assert.deepEqual((await call(path,b2)).comments.map(x=>x.body),['On my way']);
 assert.deepEqual((await call(path,a)).comments.map(x=>x.body),['Before joining','On my way']);
 assert.deepEqual((await call(path,c)).comments,[]);
 const {expires}=await call(path+'/arrival',b2,'POST',point);
 assert.ok(Date.parse(expires)<=Date.now()+900000);
 assert.deepEqual((await call(path+'/arrival',a)).points[0].point,point);
 assert.deepEqual((await call(path+'/arrival',c)).points,[]);
 await call(path+'/arrival',b2,'DELETE',{});
 assert.deepEqual((await call(path+'/arrival',a)).points,[]);
 await call(path+'/arrival',b2,'POST',point);
 await call(path+'/rsvp',b2,'POST',{going:false});
 assert.deepEqual((await call(path+'/arrival',a)).points,[]);
 assert.equal((await call(path,a)).recipients.find(r=>r.id===b.id).response,'declined');
 assert.deepEqual((await call(path,b2)).comments,[]);
 await call(chat,b2,'POST',{body:'After leaving'},403);
 await call(path+'/rsvp',b2,'POST',{going:true});
 assert.deepEqual((await call(path,b2)).comments,[]);
 const publicPlan={kind:'joinme',title:'Soccer',place:{label:'Field',x:4020,y:4090},visibility:'public'};
 const {id}=await call('/api/posts',a,'POST',publicPlan);
 const card={kind:'post',id,userIds:[b.id]};
 const invited=async()=>(await call('/api/my-plans',b2)).posts.find(p=>p.id===id)?.invitation;
 await call('/api/share',a,'POST',card);
 assert.notEqual(await invited(),'pending');
 await call('/api/share',a,'POST',{...card,invite:true});
 assert.equal(await invited(),'pending');
 await call('/api/posts/'+id,a,'PATCH',{...publicPlan,title:'Soccer in the park'});
 assert.equal(await invited(),'pending');
 await call('/api/block',b2,'POST',{userId:c.id});
 assert.ok((await call('/api/blocks',b2)).people.some(x=>x.id===c.id));
 await call('/api/block',b2,'DELETE',{userId:c.id});
 assert.deepEqual((await call('/api/blocks',b2)).people,[]);
 console.log('Verified group chat membership, invitations, edits, and blocked dads.');
 console.log('Onboarding: recommended settings, inviter friendship, greeting progress, nearby town, persisted choices and dismissal verified.');
}finally{server.kill();}
