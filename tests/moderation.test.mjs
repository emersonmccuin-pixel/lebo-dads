import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
const port=5198,base=`http://127.0.0.1:${port}`,root=new URL('../',import.meta.url);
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
 for(let i=0;i<120;i++){try{const c=await call('/api/config');if(c.devLogin&&c.appName===env.APP_NAME)break;}catch{} if(server.exitCode!==null)throw Error(log);if(i===119)throw Error('Startup timed out\n'+log);await new Promise(r=>setTimeout(r,500));}

 const a=await login('admin');const inv=await call('/api/invites',a,'POST',{});const b=await login('moderation-member',inv.code);const bi=await call('/api/invites',b,'POST',{});
 const path='/api/admin/moderation/';
 await call(path+'members',b,'GET',undefined,404);await call(path+'history',b,'GET',undefined,404);
 await call(path+'member',b,'POST',{id:a.id,action:'ban',reason:'Not authorized'},404);
 await call(path+'member',a,'POST',{id:a.id,action:'ban',reason:'Self target'},400);
 await call(path+'member',a,'POST',{id:b.id,action:'ban',reason:''},400);
 const members=await call(path+'members?q=moderation',a);check(members.members.length===1&&!('email' in members.members[0])&&!('home_enc' in members.members[0]),'member search excludes private addresses and emails');
 await call(path+'member',a,'POST',{id:b.id,action:'suspend',days:7,reason:'Temporary test suspension'});
 await call('/api/me',b,'GET',undefined,401);await call('/api/auth/dev',null,'POST',{name:'moderation-member'},403);
 await call('/api/auth/dev',null,'POST',{name:'blocked-invite',invite:bi.code},403);
 check((await call(path+'members?q=moderation',a)).members[0].suspended_until,'suspension recorded');
 await call(path+'member',a,'POST',{id:b.id,action:'restore',reason:'Suspension reviewed'});const b2=await login('moderation-member');
 await call(path+'member',a,'POST',{id:b.id,action:'ban',reason:'Test permanent restriction'});
 await call('/api/me',b2,'GET',undefined,401);await call('/api/auth/dev',null,'POST',{name:'moderation-member'},403);
 await call('/api/auth/dev',null,'POST',{name:'blocked-invite',invite:bi.code},403);
 await call(path+'member',a,'POST',{id:b.id,action:'restore',reason:'Ban reviewed'});const b3=await login('moderation-member');
 const th=await call('/api/board',b3,'POST',{cat:'question',title:'Moderation test discussion',body:'Reported content context',visibility:'members'});
 await call('/api/report',a,'POST',{threadId:th.id,reason:'Test moderation report'});
 const reports=await call(path+'reports',a),r=reports.reports[0];check(r.excerpt==='Reported content context'&&r.user_id===b.id,'report includes relevant content and author');
 await call(path+'content',b3,'POST',{id:th.id,target:'thread',action:'hide',reason:'Unauthorized'},404);
 await call(path+'content',a,'POST',{id:th.id,target:'users',action:'hide',reason:'Invalid table'},400);
 await call(path+'content',a,'POST',{id:th.id,target:'thread',action:'hide',reason:'Hide reported discussion'});
 check(!(await call('/api/board',b3)).threads.some(t=>t.id===th.id),'hidden content disappears');
 await call(path+'content',a,'POST',{id:th.id,target:'thread',action:'restore',reason:'Restore after review'});
 check((await call('/api/board',b3)).threads.some(t=>t.id===th.id),'content can be restored');
 await call(path+'report',a,'POST',{id:r.id,action:'resolve',reason:'Reviewed and addressed'});check(!(await call(path+'reports',a)).reports.length,'resolved reports leave open inbox');
 await call(path+'report',a,'POST',{id:r.id,action:'reopen',reason:'Needs another review'});check((await call(path+'reports',a)).reports.length===1,'reports can reopen');
 const log=await call(path+'history',a);check(log.actions.length===8&&log.actions.every(x=>x.actor_id===a.id&&x.reason.length>=3),'every successful decision has an audit entry');
 check(!log.actions.some(x=>x.reason==='Unauthorized'),'failed authorization does not mutate state');
 console.log(`${checks} moderation assertions passed, including restriction enforcement, invite denial, reporting, restoration, and audit history.`);
}finally{server.kill();}
