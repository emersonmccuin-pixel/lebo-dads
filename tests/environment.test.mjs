import test from 'node:test';
import assert from 'node:assert/strict';
import {mobileEnvironment} from '../mobile/environment.mjs';
import {nativeFingerprint} from '../mobile/compatibility.mjs';

test('mobile builds default to beta and reject misrouted URLs',()=>{
  const beta=mobileEnvironment({});
  const live=mobileEnvironment({RAILWAY_ENVIRONMENT_ID:'dbbf3a9d-eef4-4665-88e7-ab3d1513198a'});
  assert.equal(beta.name,'staging');
  assert.equal(live.name,'production');
  assert.notEqual(beta.origin,live.origin);
  for(const key of ['LEBO_API_URL','LEBO_PUBLIC_URL']){
    assert.throws(()=>mobileEnvironment({[key]:live.origin}));
    assert.throws(()=>mobileEnvironment({LEBO_ENV:'production',[key]:beta.origin}));
  }
  assert.throws(()=>mobileEnvironment({LEBO_ENV:'production',RAILWAY_ENVIRONMENT_ID:'2e40ef4c-8f41-4b65-beef-4328438f3af1'}));
  assert.throws(()=>mobileEnvironment({RAILWAY_ENVIRONMENT_ID:'unrecognized'}));
  assert.throws(()=>mobileEnvironment({LEBO_ENV:'prod'}));
});

test('the same native app has different staging and production channels',async()=>{
  const keys=['LEBO_ENV','RAILWAY_ENVIRONMENT_ID','LEBO_API_URL','LEBO_PUBLIC_URL'];
  const saved={...process.env};
  try{
    for(const k of keys) delete process.env[k];
    const beta=await nativeFingerprint();
    process.env.LEBO_ENV='production';
    assert.notEqual(await nativeFingerprint(),beta);
  }finally{
    for(const k of keys) if(saved[k]===undefined) delete process.env[k]; else process.env[k]=saved[k];
  }
});
