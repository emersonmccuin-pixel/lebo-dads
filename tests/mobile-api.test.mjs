import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

test('web and native sessions stay isolated; native logout revokes its device',async()=>{
  const uploads=await mkdtemp(join(tmpdir(),'lebo-mobile-test-'));
  const env={...process.env,PORT:'0',HOST:'127.0.0.1',DEV_LOGIN:'1',NATIVE_ENABLED:'1',BACKGROUND_JOBS:'0',UPLOAD_DIR:uploads};
  // The test creates and revokes its own review code. A deployed override takes precedence over it.
  for(const k of ['APP_REVIEW_CODE','DATABASE_URL','RAILWAY_ENVIRONMENT_ID','RAILWAY_ENVIRONMENT','RAILWAY_PROJECT_ID','RESEND_API_KEY','HOME_KEY','FCM_SERVICE_ACCOUNT_JSON','APNS_PRIVATE_KEY'])delete env[k];
  const server=spawn(process.execPath,['serve.mjs'],{cwd:resolve(import.meta.dirname,'..'),env,stdio:['ignore','pipe','pipe']});
  let output=''; server.stdout.on('data',c=>output+=c);server.stderr.on('data',c=>output+=c);
  try{
    const port=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Server startup timed out: '+output)),20000);server.stdout.on('data',()=>{const m=/listening on (\d+)/.exec(output);if(m){clearTimeout(timer);resolve(+m[1]);}});server.on('exit',code=>{clearTimeout(timer);reject(Error('Server exited '+code+': '+output));});});
    const base=`http://127.0.0.1:${port}`;
    const mobile={'x-lebo':'1','x-lebo-native':'1',Origin:'capacitor://localhost','Content-Type':'application/json'};
    const call=(path,{body,headers={},method=body?'POST':'GET'}={})=>fetch(base+path,{method,headers:{...mobile,...headers},...(body?{body:JSON.stringify(body)}:{})});
    let r=await call('/api/auth/dev',{body:{name:'admin'}});assert.equal(r.status,200);const login=await r.json();assert.match(login.sessionToken,/^[a-f0-9]{64}$/);assert.equal(r.headers.get('set-cookie'),null);
    const auth={Authorization:`Bearer ${login.sessionToken}`};
    assert.equal((await call('/api/me',{headers:auth})).status,200);
    assert.equal((await call('/api/me',{headers:{...auth,Origin:'https://evil.invalid'}})).status,401);
    assert.equal((await fetch(base+'/api/me',{headers:{Cookie:`sid=${login.sessionToken}`}})).status,401);
    const web=await fetch(base+'/api/auth/dev',{method:'POST',headers:{'x-lebo':'1','Content-Type':'application/json'},body:JSON.stringify({name:'admin'})});
    const cookie=web.headers.get('set-cookie').split(';')[0];const webToken=cookie.split('=')[1];
    assert.equal((await fetch(base+'/api/me',{headers:{Cookie:cookie}})).status,200);
    assert.equal((await call('/api/me',{headers:{Authorization:`Bearer ${webToken}`}})).status,401);
    r=await call('/api/native/device',{headers:auth,body:{id:'11111111-1111-4111-8111-111111111111',platform:'ios',environment:'production',token:'a'.repeat(64)}});assert.equal(r.status,200);
    assert.equal((await(await call('/api/native/diagnostics',{headers:auth})).json()).devices.length,1);
    assert.equal((await call('/api/me',{method:'PATCH',headers:{...auth,Origin:'https://evil.invalid'},body:{name:'hijack'}})).status,403);
    assert.equal((await call('/api/logout',{body:{},headers:auth})).status,200);
    assert.equal((await call('/api/me',{headers:auth})).status,401);
    const next=await(await call('/api/auth/dev',{body:{name:'admin'}})).json();
    assert.equal((await(await call('/api/native/diagnostics',{headers:{Authorization:`Bearer ${next.sessionToken}`}})).json()).devices.length,0);
    assert.equal((await fetch(base+'/api/me',{headers:{Cookie:cookie}})).status,200);
    const preflight=await call('/api/native/device',{method:'OPTIONS'});assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),'capacitor://localhost');
    assert.equal((await fetch(base+'/server/native.mjs')).status,404);
    assert.equal((await fetch(base+'/support')).status,200);
    const adminAuth={Authorization:`Bearer ${next.sessionToken}`};
    const revCreate=await call('/api/admin/review-access',{headers:adminAuth,body:{}});
    assert.equal(revCreate.status,200);
    const {code:revCode}=await revCreate.json();
    assert.match(revCode,/^rev_/);
    const revInfo=await(await call('/api/invite-info?code='+encodeURIComponent(revCode))).json();
    assert.equal(revInfo.valid,true);assert.equal(revInfo.reviewDemo,true);
    const revLogin=await call('/api/auth/review',{body:{code:revCode}});
    assert.equal(revLogin.status,200);
    const revSession=await revLogin.json();
    assert.match(revSession.sessionToken,/^[a-f0-9]{64}$/);
    assert.equal(revSession.me.onboarded,true);
    assert.equal((await call('/api/me',{headers:{Authorization:`Bearer ${revSession.sessionToken}`}})).status,200);
    assert.equal((await call('/api/admin/review-access',{method:'DELETE',headers:adminAuth,body:{}})).status,200);
    assert.equal((await call('/api/me',{headers:{Authorization:`Bearer ${revSession.sessionToken}`}})).status,401);
    assert.equal((await call('/api/auth/review',{body:{code:revCode}})).status,403);
  }catch(error){
    error.message += '\nIsolated test server output:\n' + output;
    throw error;
  }finally{
    server.kill();await new Promise(resolve=>{if(server.exitCode!==null)resolve();else server.once('exit',resolve);});
    await rm(uploads,{recursive:true,force:true});
  }
});
