import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PREF_DEFAULTS,RECOMMENDED_PREFS,prefsOf,quietNow,allowsPush} from '../server/notification-preferences.mjs';
test('existing preferences survive; new recommendations silence broad pushes only',()=>{
 assert.deepEqual(prefsOf('{}'),PREF_DEFAULTS);
 assert.equal(prefsOf('{"dm":false,"quiet":false}').dm,'none');
 assert.deepEqual(prefsOf('42'),PREF_DEFAULTS);
 const noon=new Date('2026-11-29T17:00:00Z'),night=new Date('2026-11-30T02:00:00Z');
 assert.equal(allowsPush(RECOMMENDED_PREFS,'board',noon),false);
 assert.equal(allowsPush(RECOMMENDED_PREFS,'events',noon),false);
 assert.equal(allowsPush(RECOMMENDED_PREFS,'dm',noon),true);
 assert.equal(allowsPush(RECOMMENDED_PREFS,'dm',night),false);
 assert.equal(quietNow(RECOMMENDED_PREFS,new Date('2026-11-29T12:59:00Z')),true);
 assert.equal(quietNow(RECOMMENDED_PREFS,new Date('2026-11-29T13:00:00Z')),false);
 assert.equal(allowsPush({...RECOMMENDED_PREFS,quiet:false},'dm',night),true);
});
