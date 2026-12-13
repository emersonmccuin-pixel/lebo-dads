import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { generateKeyPair, exportPKCS8, SignJWT } from 'jose';
import { createNative, verifyIdentity, retryOutcome } from '../server/native.mjs';

test('identity verification rejects wrong nonce, audience, expired token, and unverified email',async()=>{
  const {publicKey,privateKey}=await generateKeyPair('RS256');
  const token=async(extra={},aud='mobile')=>new SignJWT({nonce:'challenge',email:'test@example.invalid',email_verified:true,...extra}).setProtectedHeader({alg:'RS256'}).setIssuer('https://accounts.google.com').setAudience(aud).setSubject('google-test').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  assert.equal((await verifyIdentity('google',await token(),'challenge',publicKey,['mobile'])).sub,'google-test');
  await assert.rejects(verifyIdentity('google',await token(),'wrong',publicKey,['mobile']));
  await assert.rejects(verifyIdentity('google',await token({},'other'),'challenge',publicKey,['mobile']));
  await assert.rejects(verifyIdentity('google',await token({email_verified:false}),'challenge',publicKey,['mobile']));
  const expired=await new SignJWT({nonce:'challenge',email:'test@example.invalid',email_verified:true}).setProtectedHeader({alg:'RS256'}).setIssuer('https://accounts.google.com').setAudience('mobile').setSubject('test').setIssuedAt(1).setExpirationTime(2).sign(privateKey);
  await assert.rejects(verifyIdentity('google',expired,'challenge',publicKey,['mobile']));
});

test('durable native delivery deduplicates, retries, rechecks visibility, and follows session revocation',async()=>{
  const db=new PGlite(); const q=async(s,p=[])=>(await db.query(s,p)).rows;
  await db.exec(`CREATE TABLE users(id INT PRIMARY KEY); CREATE TABLE sessions(token TEXT PRIMARY KEY,user_id INT REFERENCES users(id),expires_at TIMESTAMPTZ); INSERT INTO users VALUES(1),(2); INSERT INTO sessions VALUES('session',1,now()+interval '1 day');`);
  let visible=true,calls=0,status=503;
  const native=await createNative(q,async()=>visible,async()=>{calls++;return{status,code:status===200?'ACCEPTED':'TEMPORARY'};});
  await q("INSERT INTO native_devices(id,user_id,session_token,platform,environment,token) VALUES('device',1,'session','ios','production','test-token')");
  const event={eventId:'event-1',title:'Test',body:'Private test',link:{thread:1},pref:'board'};
  await native.enqueue(1,event); await native.enqueue(1,event);
  assert.equal((await q('SELECT * FROM native_deliveries')).length,1);
  await native.drain(); assert.equal(calls,1); assert.equal((await q('SELECT status FROM native_deliveries'))[0].status,'pending');
  await q('UPDATE native_deliveries SET next_at=now()'); status=200; await native.drain();
  const accepted=(await q('SELECT * FROM native_deliveries'))[0];assert.equal(accepted.status,'accepted');assert.equal(accepted.attempts,2);assert.equal(accepted.payload,'{}');
  await native.enqueue(1,{...event,eventId:'hidden'});visible=false;await native.drain();assert.equal(calls,2);assert.equal((await q("SELECT status FROM native_deliveries WHERE event_id='hidden'"))[0].status,'suppressed');
  visible=true;await native.enqueue(1,{...event,eventId:'after-logout'});await q("DELETE FROM sessions WHERE token='session'");await native.drain();assert.equal(calls,2);assert.equal((await q('SELECT * FROM native_devices')).length,0);
  const nonce=await native.challenge();await assert.rejects(native.identity('google','invalid',nonce));await assert.rejects(native.identity('google','invalid',nonce),/expired/);
  assert.equal(retryOutcome(503,5),'failed');assert.equal(retryOutcome(410,1),'invalid');assert.equal(retryOutcome(403,1),'failed');
  await db.close();
});

test('Sign in with Apple exchanges authorization code and revokes refresh token on account deletion',async()=>{
  const db=new PGlite(); const q=async(s,p=[])=>(await db.query(s,p)).rows;
  await db.exec(`CREATE TABLE users(id INT PRIMARY KEY); CREATE TABLE sessions(token TEXT PRIMARY KEY,user_id INT REFERENCES users(id),expires_at TIMESTAMPTZ); INSERT INTO users VALUES(1);`);
  const {privateKey}=await generateKeyPair('ES256',{extractable:true});
  const pem=await exportPKCS8(privateKey);
  const env={APNS_KEY_ID:'K123',APNS_TEAM_ID:'T123',APNS_PRIVATE_KEY:pem};
  const requests=[];
  const mockFetch=async(url,opts)=>{
    requests.push({url,body:Object.fromEntries(new URLSearchParams(opts.body.toString()))});
    if(url.endsWith('/auth/token'))return Response.json({refresh_token:'apple-rt-abc'});
    if(url.endsWith('/auth/revoke'))return new Response('',{status:200});
    throw Error('unexpected url');
  };
  const native=await createNative(q,async()=>true,undefined,mockFetch);
  const rt=await native.exchangeAppleCode('apple-auth-code-xyz',env);
  assert.equal(rt,'apple-rt-abc');
  assert.equal(requests[0].url,'https://appleid.apple.com/auth/token');
  assert.equal(requests[0].body.code,'apple-auth-code-xyz');
  await q("INSERT INTO native_identities(provider,subject,user_id,refresh_token) VALUES('apple','sub-1',1,$1)",[rt]);
  await native.revokeUser(1,env);
  assert.equal(requests[1].url,'https://appleid.apple.com/auth/revoke');
  assert.equal(requests[1].body.token,'apple-rt-abc');
  assert.equal(requests[1].body.token_type_hint,'refresh_token');
  await db.close();
});
