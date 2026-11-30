import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setupUpdates} from '../mobile/updates.js';
import {mobileReleaseRoute} from '../server/mobile-release.mjs';

const ch = 'c'.repeat(32), id = 'release-' + 'a'.repeat(24);
const manifest = {schema: 1, compatibility: ch, bundleId: id, checksum: 'b'.repeat(64), signature: 's'.repeat(512), url: 'https://example.com/mobile-releases/' + id + '.zip', revision: 'new'};
const plugin = calls => ({getChannel: async () => ({channel: ch}), getBlockedBundles: async () => ({bundleIds: []}), getCurrentBundle: async () => ({bundleId: null}), getBundles: async () => ({bundleIds: []}), ready: async () => {}, downloadBundle: async () => calls.push('download'), setNextBundle: async () => calls.push('stage')});

test('each native app asks for the update built for its own channel', async () => {
  const urls = [], calls = [];
  const updates = setupUpdates({apiBase: 'https://example.com', compatibility: ch, revision: 'old'}, async url => { urls.push(url); return Response.json(manifest); }, {addListener() {}}, plugin(calls));
  await updates.ready(); await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(urls, ['https://example.com/mobile-release/' + ch + '.json']);
  assert.deepEqual(calls, ['download', 'stage']);
});

test('falls back to the legacy manifest when the server has no channel file', async () => {
  const urls = [];
  const updates = setupUpdates({apiBase: 'https://example.com', compatibility: ch, revision: 'old'}, async url => { urls.push(url); return url.includes('/mobile-release/') ? new Response('', {status: 404}) : Response.json(manifest); }, {addListener() {}}, plugin([]));
  await updates.ready(); await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(urls, ['https://example.com/mobile-release/' + ch + '.json', 'https://example.com/mobile-release.json']);
});

test('server serves per-channel manifests and rejects odd channel names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lebo-channel-')), cwd = process.cwd();
  await mkdir(join(dir, 'release')); await writeFile(join(dir, 'release', 'channel-' + ch + '.json'), JSON.stringify(manifest));
  process.chdir(dir);
  try {
    const call = async url => { const res = {code: 0, body: null, setHeader() {}, writeHead(c) { this.code = c; }, end(b) { this.body = b; }}; const handled = await mobileReleaseRoute({method: 'GET', headers: {}}, res, url, async () => '[]'); return {handled, ...res}; };
    const ok = await call('/mobile-release/' + ch + '.json');
    assert.equal(ok.code, 200); assert.equal(JSON.parse(ok.body).bundleId, id);
    assert.equal((await call('/mobile-release/' + 'd'.repeat(32) + '.json')).code, 404);
    assert.equal((await call('/mobile-release/../../etc.json')).handled, false);
  } finally { process.chdir(cwd); await rm(dir, {recursive: true, force: true}); }
});
