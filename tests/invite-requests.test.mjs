import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const port = 5194, base = `http://127.0.0.1:${port}`, root = new URL('../', import.meta.url);
const env = { ...process.env };
for (const k of ['DATABASE_URL', 'RAILWAY_ENVIRONMENT_ID', 'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RESEND_API_KEY', 'EMAIL_FROM', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_CLIENT_ID', 'ADMIN_EMAILS', 'ADMIN_CLAIM_CODE', 'HOME_KEY', 'VAPID_PUBLIC', 'VAPID_PRIVATE', 'NODE_OPTIONS']) delete env[k];
Object.assign(env, { DEV_LOGIN: '1', PORT: String(port), HOST: '127.0.0.1', APP_URL: base, UPLOAD_DIR: 'tools/lifecycle-test-data', APP_NAME: 'Lebo Dads - invite request tests' });

const server = spawn(process.execPath, ['serve.mjs'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', b => log += b);
server.stderr.on('data', b => log += b);

async function call(path, user, method = 'GET', body, expected = 200) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'x-lebo': '1',
      'content-type': 'application/json',
      ...(user?.cookie ? { cookie: user.cookie } : {}),
      'x-forwarded-for': user?.ip || '127.0.0.1'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await r.json();
  assert.equal(r.status, expected, `${method} ${path}: ${JSON.stringify(data)}`);
  return { ...data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
}

async function login(name, invite) {
  const r = await call('/api/auth/dev', null, 'POST', { name, invite });
  return { id: r.me.id, cookie: r.cookie, ip: `127.0.0.${r.me.id + 20}` };
}

try {
  for (let i = 0; i < 120; i++) {
    try { const c = await call('/api/config'); if (c.devLogin && c.appName === env.APP_NAME) break; } catch {}
    if (server.exitCode !== null) throw Error(log);
    if (i === 119) throw Error('Startup timed out\n' + log);
    await new Promise(r => setTimeout(r, 500));
  }

  // First user becomes organizer/admin
  const admin = await login('admin');
  const inv = await call('/api/invites', admin, 'POST', {});
  const member = await login('regular-dad', inv.code);

  // Validation checks
  await call('/api/invite-requests', { ip: '10.0.0.1' }, 'POST', { name: 'A', email: 'mike@example.com' }, 400);
  await call('/api/invite-requests', { ip: '10.0.0.1' }, 'POST', { name: 'Mike R.', email: 'not-an-email' }, 400);

  // Public dad submits invite request
  const req1 = await call('/api/invite-requests', { ip: '10.0.0.2' }, 'POST', {
    name: 'Mike R.',
    email: 'mike@example.com',
    hood: 'Virginia Manor',
    note: 'Two kids at Foster'
  });
  assert.equal(req1.ok, true);

  // Duplicate pending request updates gracefully without creating a duplicate
  const dup = await call('/api/invite-requests', { ip: '10.0.0.3' }, 'POST', {
    name: 'Mike R.',
    email: 'mike@example.com',
    hood: 'Virginia Manor',
    note: 'Two kids at Foster, heard from Dave'
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.alreadyPending, true);

  // Non-admin cannot view or act on invite requests
  await call('/api/admin/invite-requests', member, 'GET', undefined, 404);

  // Admin receives in-app notification + email alert
  await new Promise(r => setTimeout(r, 100));
  const notifs = await call('/api/notifications', admin);
  const invNotif = notifs.items.find(n => n.title.includes('Mike R.'));
  assert.ok(invNotif, 'admin received in-app notification for invite request');
  assert.deepEqual(invNotif.link, { tab: 'you', organizer: 'invites' });

  const outbox1 = await call('/api/dev/outbox', null);
  assert.ok(outbox1.outbox.some(e => e.to === 'admin@dev.test' && e.subject.includes('Mike R.')), 'admin received email alert');

  // Admin lists pending invite requests
  const list1 = await call('/api/admin/invite-requests', admin);
  assert.equal(list1.pendingCount, 1);
  assert.equal(list1.requests.length, 1);
  assert.equal(list1.requests[0].email, 'mike@example.com');
  assert.equal(list1.requests[0].hood, 'Virginia Manor');

  // Admin approves request -> generates invite & emails requester
  const approved = await call(`/api/admin/invite-requests/${list1.requests[0].id}/approve`, admin, 'POST', {});
  assert.equal(approved.ok, true);
  assert.ok(approved.code);
  assert.ok(approved.link.includes('?invite=' + approved.code));
  assert.equal(approved.emailed, true);

  const outbox2 = await call('/api/dev/outbox', null);
  assert.ok(outbox2.outbox.some(e => e.to === 'mike@example.com' && e.text.includes(approved.code)), 'requester received approval invite email');

  // Invite code is valid and allows joining
  const info = await call(`/api/invite-info?code=${encodeURIComponent(approved.code)}`, null);
  assert.equal(info.valid, true);

  // Second request can be dismissed
  await call('/api/invite-requests', { ip: '10.0.0.4' }, 'POST', { name: 'Spam Bot', email: 'spam@example.com' });
  const list2 = await call('/api/admin/invite-requests', admin);
  assert.equal(list2.pendingCount, 1);
  const spamReq = list2.requests.find(r => r.email === 'spam@example.com');
  await call(`/api/admin/invite-requests/${spamReq.id}/dismiss`, admin, 'POST', {});
  const list3 = await call('/api/admin/invite-requests', admin);
  assert.equal(list3.pendingCount, 0);

  // Notification read/unread toggle and clear-read flow
  const beforeUnread = (await call('/api/notifications/unread', admin)).unread;
  await call('/api/notifications/read', admin, 'POST', { ids: [invNotif.id] });
  assert.equal((await call('/api/notifications/unread', admin)).unread, beforeUnread - 1);
  await call('/api/notifications/read', admin, 'POST', { ids: [invNotif.id], unread: true });
  assert.equal((await call('/api/notifications/unread', admin)).unread, beforeUnread);
  await call('/api/notifications/read', admin, 'POST', { ids: [invNotif.id] });
  const cleared = await call('/api/notifications/clear', admin, 'POST', { readOnly: true });
  assert.equal(cleared.deleted, 1);
  assert.equal((await call('/api/notifications', admin)).items.some(n => n.id === invNotif.id), false);

  console.log('Invite request + notification read/unread/clear flow verified.');
} finally {
  server.kill();
}
