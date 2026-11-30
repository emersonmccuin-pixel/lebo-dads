import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
const port=5197,base=`http://127.0.0.1:${port}`,root=new URL('../',import.meta.url);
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
 const a=await login('admin'); const inv=await call('/api/invites',a,'POST',{}); const b=await login('requester',inv.code),c=await login('recipient',inv.code);
 check((await call('/api/friends',b)).friends.some(x=>x.id===a.id),'inviter becomes friend automatically');
 await call('/api/me',b,'PATCH',{discoverable:true}); await call('/api/me',c,'PATCH',{discoverable:true});
 await call('/api/friends/request',b,'POST',{userId:c.id});
 check((await call('/api/friends',c)).incoming.some(x=>x.id===b.id),'recipient gets incoming request');
 check(!(await call('/api/friends',b)).friends.some(x=>x.id===c.id),'request alone does not create friendship');
 await call('/api/friends/respond',b,'POST',{userId:c.id,accept:true});
 check(!(await call('/api/friends',b)).friends.some(x=>x.id===c.id),'sender cannot approve own request');
 await call('/api/friends/respond',c,'POST',{userId:b.id,accept:true});
 check((await call('/api/friends',b)).friends.some(x=>x.id===c.id),'recipient approval creates friendship');
 await call('/api/friends/remove',b,'POST',{userId:c.id});
 await call('/api/friends/request',b,'POST',{userId:c.id});
 await call('/api/friends/respond',c,'POST',{userId:b.id,accept:false});
 check(!(await call('/api/friends',c)).incoming.some(x=>x.id===b.id),'recipient can decline');
 await call('/api/block',c,'POST',{userId:b.id}); await call('/api/friends/request',b,'POST',{userId:c.id},404);
 console.log(`${checks} friendship checks passed, including invitation acceptance, recipient-only approval, decline and blocking.`);
}finally{server.kill();}
