import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyDatabase} from '../server/database-boundary.mjs';

test('Railway startup rejects missing or crossed databases before writes',async()=>{
  for(const [id,target] of [['2e40ef4c-8f41-4b65-beef-4328438f3af1','staging'],['dbbf3a9d-eef4-4665-88e7-ab3d1513198a','production']]){
    const env={RAILWAY_ENVIRONMENT_ID:id,DATABASE_URL:'test'};
    for(const marker of [null,'staging','production']){
      const check=verifyDatabase(async sql=>{
        assert.equal(sql,"SELECT current_setting('lebo.environment', true) AS marker");
        return [{marker}];
      },env);
      if(marker===target)await check;
      else await assert.rejects(check,/marker/);
    }
    await assert.rejects(verifyDatabase(null,{...env,DATABASE_URL:''}),/PostgreSQL/);
  }
});
