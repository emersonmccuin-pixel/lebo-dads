import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
test('packaged app includes data referenced inside the extracted page script',()=>{
  const root=resolve(import.meta.dirname,'..');
  execFileSync(process.execPath,['mobile/build.mjs'],{cwd:root,stdio:'pipe'});
  const source=readFileSync(resolve(root,'guide.html'),'utf8');
  const manifest=JSON.parse(readFileSync(resolve(root,'dist/build-info.json')));
  const refs=[...source.matchAll(/data\/([a-zA-Z0-9_-]+\.(?:json|jpg|png|webp))/g)].map(m=>m[1]);
  assert.ok(refs.length>0);
  for(const name of new Set(refs)) {
    const expected=readFileSync(resolve(root,'data',name));
    const actual=readFileSync(resolve(root,'dist/data',name));
    assert.ok(actual.equals(expected),name+' must match the web source');
    assert.equal(manifest.dataHashes[name],createHash('sha256').update(actual).digest('hex'));
  }
});
