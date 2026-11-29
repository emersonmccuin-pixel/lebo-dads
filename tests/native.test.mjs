import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { generateKeyPair, SignJWT } from 'jose';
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
