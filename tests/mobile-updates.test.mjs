import {test} from 'node:test';
import assert from 'node:assert/strict';
import {eligibleRelease,setupUpdates} from '../mobile/updates.js';
const config={apiBase:'https://example.com',compatibility:'native-v1',revision:'local'};
const manifest={schema:1,compatibility:'native-v1',bundleId:'release-'+'a'.repeat(24),checksum:'b'.repeat(64),signature:'s'.repeat(512),url:'https://example.com/mobile-releases/release-'+'a'.repeat(24)+'.zip',revision:'new'};
test('update eligibility rejects incompatible, blocked and foreign bundles',()=>{
  assert.equal(eligibleRelease(manifest,'native-v1',config),true);
  assert.equal(eligibleRelease(manifest,'native-v2',config),false);
  assert.equal(eligibleRelease(manifest,'native-v1',config,[manifest.bundleId]),false);
  assert.equal(eligibleRelease({...manifest,url:'https://evil.example/app.zip'},'native-v1',config),false);
});
test('updates stage only after successful download and never interrupt the active app',async()=>{
  let fail=false;const calls=[];
  const plugin={getChannel:async()=>({channel:'native-v1'}),getBlockedBundles:async()=>({bundleIds:[]}),getCurrentBundle:async()=>({bundleId:null}),getBundles:async()=>({bundleIds:[]}),ready:async()=>calls.push('ready'),downloadBundle:async()=>{calls.push('download');if(fail)throw Error('bad signature');},setNextBundle:async()=>calls.push('stage'),reload:async()=>calls.push('reload')};
  const updates=setupUpdates(config,async()=>Response.json(manifest),{addListener(){}},plugin);
  await updates.ready();await new Promise(r=>setTimeout(r,25));assert.deepEqual(calls,['ready','download','stage']);
  calls.length=0;fail=true;await updates.check();assert.deepEqual(calls,['download']);
});
test('an incompatible downloaded app resets before acknowledging startup',async()=>{
  const calls=[];const updates=setupUpdates(config,null,{addListener(){}},{getChannel:async()=>({channel:'different-native'}),reset:async()=>calls.push('reset'),reload:async()=>calls.push('reload'),ready:async()=>calls.push('ready')});
  await updates.ready();assert.deepEqual(calls,['reset','reload']);
});
