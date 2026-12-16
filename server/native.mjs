import { randomBytes, createHash } from 'node:crypto';
import { connect } from 'node:http2';
import { createRemoteJWKSet, jwtVerify, importPKCS8, SignJWT } from 'jose';
import { GoogleAuth } from 'google-auth-library';

export const hash = value => createHash('sha256').update(String(value)).digest('hex');
export const nativeEnabled = process.env.NATIVE_ENABLED === '1';
const origins = new Set(['capacitor://localhost', 'https://localhost']);
export const nativeRequest = req => nativeEnabled && req.headers['x-lebo-native'] === '1' && (!req.headers.origin || origins.has(req.headers.origin));
export const bearer = req => /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1] || null;
export function nativeCors(req, res) {
  if (!nativeEnabled || !origins.has(req.headers.origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Lebo, X-Lebo-Native');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204); res.end(); return true;
}

const jwks = {
  google: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')),
  apple: createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys')),
};
export const audiences = provider => (process.env[provider === 'apple' ? 'APPLE_CLIENT_IDS' : 'NATIVE_GOOGLE_CLIENT_IDS'] || '').split(',').map(s => s.trim()).filter(Boolean);
export async function verifyIdentity(provider, token, nonce, key = jwks[provider], allowed = audiences(provider)) {
  if (!['google', 'apple'].includes(provider) || !allowed.length) throw new Error('This sign-in method is not configured.');
  const { payload } = await jwtVerify(token, key, {
    algorithms: provider === 'apple' ? ['RS256'] : ['RS256'],
    issuer: provider === 'apple' ? 'https://appleid.apple.com' : ['https://accounts.google.com', 'accounts.google.com'],
    audience: allowed, maxTokenAge: '10m', requiredClaims: ['exp','iat','sub','nonce','aud','iss'],
  });
  if (!nonce || payload.nonce !== nonce || !payload.sub) throw new Error('Sign-in challenge did not match.');
  if (payload.email && ![true, 'true'].includes(payload.email_verified)) throw new Error('Email is not verified.');
  if (provider === 'google' && !payload.email) throw new Error('Google did not verify an email address.');
  return { sub: payload.sub, email: payload.email || '', name: payload.name || '', avatar: payload.picture || null };
}

export function retryOutcome(status, attempt) {
  if (status === 410) return 'invalid';
  if ((status === 429 || status >= 500 || status === 0) && attempt < 5) return 'pending';
  return 'failed';
}

let apnsTokenCache = { sig: '', jwt: '', exp: 0 };
const apnsClients = new Map();
async function apnsJwt(kid, team, pem) {
  const sig = `${kid}:${team}:${pem.slice(0, 32)}:${pem.length}`;
  const now = Date.now();
  if (apnsTokenCache.sig === sig && now < apnsTokenCache.exp) return apnsTokenCache.jwt;
  const key = await importPKCS8(pem.replace(/\\n/g, '\n'), 'ES256');
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid }).setIssuer(team).setIssuedAt().sign(key);
  apnsTokenCache = { sig, jwt, exp: now + 45 * 60e3 };
  return jwt;
}
function apnsClientFor(env) {
  const host = env === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  const existing = apnsClients.get(host);
  if (existing && !existing.closed && !existing.destroyed) return existing;
  const client = connect(host);
  const drop = () => { if (apnsClients.get(host) === client) apnsClients.delete(host); };
  client.on('close', drop);
  client.on('error', drop);
  apnsClients.set(host, client);
  return client;
}
async function apns(device, payload) {
  const { APNS_KEY_ID: kid, APNS_TEAM_ID: team, APNS_PRIVATE_KEY: pem, APNS_TOPIC: topic } = process.env;
  if (!kid || !team || !pem || !topic) return { status: 503, code: 'APNS_NOT_CONFIGURED' };
  const jwt = await apnsJwt(kid, team, pem);
  return new Promise(resolve => {
    const client = apnsClientFor(device.environment);
    let done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { try { req.close(); } catch {} finish({ status: 0, code: 'TIMEOUT' }); }, 15000);
    const req = client.request({ ':method': 'POST', ':path': `/3/device/${device.token}`, authorization: `bearer ${jwt}`, 'apns-topic': topic, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600) });
    let status = 0, body = '';
    req.on('response', h => { status = Number(h[':status']); });
    req.on('data', chunk => { body += chunk; });
    req.on('error', () => finish({ status: 0, code: 'NETWORK_ERROR' }));
    req.on('end', () => {
      let reason; try { reason = JSON.parse(body).reason; } catch {}
      finish({ status: reason === 'BadDeviceToken' || reason === 'Unregistered' ? 410 : status, code: status === 200 ? 'ACCEPTED' : String(reason || 'APNS_ERROR').slice(0, 80) });
    });
    req.end(JSON.stringify({ aps: { alert: { title: payload.title, body: payload.body }, sound: 'default', 'thread-id': payload.tag || 'lebo' }, destination: payload.destination, eventId: payload.eventId }));
  });
}
let firebaseAuth;
async function fcm(device, payload) {
  if (!process.env.FCM_SERVICE_ACCOUNT_JSON) return { status: 503, code: 'FCM_NOT_CONFIGURED' };
  const credentials = JSON.parse(process.env.FCM_SERVICE_ACCOUNT_JSON);
  firebaseAuth ||= new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
  const token = await firebaseAuth.getAccessToken();
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(credentials.project_id)}/messages:send`, {
    method: 'POST', signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token: device.token, notification: { title: payload.title, body: payload.body }, data: { destination: JSON.stringify(payload.destination), eventId: payload.eventId }, android: { priority: 'high', ttl: '3600s', notification: { channel_id: 'lebo-messages', tag: payload.tag || payload.eventId, icon: 'ic_stat_lebo' } } } }),
  });
  const data = await response.json().catch(() => ({}));
  const code = data.error?.details?.find(x => x.errorCode)?.errorCode || data.error?.status || 'ACCEPTED';
  return { status: code === 'UNREGISTERED' ? 410 : response.status, code: String(code).slice(0, 80) };
}

export async function appleClientSecret(clientId = audiences('apple')[0] || 'app.lebodads', env = process.env) {
  const kid = env.APPLE_KEY_ID || env.APNS_KEY_ID;
  const team = env.APPLE_TEAM_ID || env.APNS_TEAM_ID;
  const pem = env.APPLE_PRIVATE_KEY || env.APNS_PRIVATE_KEY;
  if (!kid || !team || !pem || !clientId) return null;
  const key = await importPKCS8(pem.replace(/\\n/g, '\n'), 'ES256');
  const secret = await new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuer(team)
    .setSubject(clientId)
    .setAudience('https://appleid.apple.com')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
  return { clientId, secret };
}

export async function createNative(q, canSend, deliver = (device, payload) => device.platform === 'ios' ? apns(device, payload) : fcm(device, payload), fetchImpl = fetch) {
  await q(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'web'`);
  await q(`CREATE TABLE IF NOT EXISTS native_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, refresh_token TEXT, PRIMARY KEY(provider, subject), UNIQUE(provider, user_id))`);
  await q(`ALTER TABLE native_identities ADD COLUMN IF NOT EXISTS refresh_token TEXT`);
  await q(`CREATE TABLE IF NOT EXISTS native_challenges (nonce_hash TEXT PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS native_devices (id TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, session_token TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE, platform TEXT NOT NULL, environment TEXT NOT NULL, token TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(platform,token))`);
  await q(`CREATE TABLE IF NOT EXISTS native_deliveries (id SERIAL PRIMARY KEY, device_id TEXT NOT NULL REFERENCES native_devices(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, event_id TEXT NOT NULL, payload TEXT NOT NULL, policy TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0, provider_code TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), next_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(device_id,event_id))`);
  await q(`CREATE INDEX IF NOT EXISTS native_due ON native_deliveries(status,next_at)`);
  async function challenge(userId = null) {
    await q('DELETE FROM native_challenges WHERE expires_at < now()');
    const nonce = randomBytes(32).toString('hex');
    await q(`INSERT INTO native_challenges VALUES($1,$2,now()+interval '5 minutes')`, [hash(nonce), userId]); return nonce;
  }
  async function identity(provider, token, nonce, userId = null) {
    const used = await q(`DELETE FROM native_challenges WHERE nonce_hash=$1 AND expires_at>now() AND user_id IS NOT DISTINCT FROM $2 RETURNING nonce_hash`, [hash(nonce), userId]);
    if (!used.length) throw new Error('Sign-in expired. Please try again.');
    return verifyIdentity(provider, token, nonce);
  }
  async function enqueue(userId, n) {
    const eventId = n.eventId || randomBytes(16).toString('hex');
    const payload = { eventId, title: n.title, body: String(n.body || '').slice(0, 160), tag: n.group, destination: n.link || {} };
    await q(`INSERT INTO native_deliveries(device_id,user_id,event_id,payload,policy) SELECT d.id,d.user_id,$2,$3,$4 FROM native_devices d JOIN sessions s ON s.token=d.session_token WHERE d.user_id=$1 AND s.expires_at>now() ON CONFLICT(device_id,event_id) DO NOTHING`, [userId, eventId, JSON.stringify(payload), JSON.stringify(n)]);
    return eventId;
  }
  let running = false;
  async function drain() {
    if (running) return; running = true;
    try {
      await q(`UPDATE native_deliveries SET status='pending' WHERE status='sending' AND updated_at<now()-interval '5 minutes'`);
      const rows = await q(`UPDATE native_deliveries SET status='sending',attempts=attempts+1,updated_at=now() WHERE id IN (SELECT id FROM native_deliveries WHERE status='pending' AND next_at<=now() ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING *`);
      for (const row of rows) {
        const device = (await q(`SELECT d.* FROM native_devices d JOIN sessions s ON s.token=d.session_token WHERE d.id=$1 AND d.user_id=$2 AND s.expires_at>now()`, [row.device_id, row.user_id]))[0];
        if (!device || Date.now() - new Date(row.created_at).getTime() > 3600000 || !await canSend(row.user_id, JSON.parse(row.policy))) {
          await q(`UPDATE native_deliveries SET status='suppressed',payload='{}',policy='{}',updated_at=now() WHERE id=$1`, [row.id]); continue;
        }
        let result; try { result = await deliver(device, JSON.parse(row.payload)); } catch { result = { status: 0, code: 'PROVIDER_ERROR' }; }
        const status = result.status >= 200 && result.status < 300 ? 'accepted' : retryOutcome(result.status, row.attempts);
        await q(`UPDATE native_deliveries SET status=$2,provider_code=$3,updated_at=now(),next_at=now()+($4 * interval '1 second'),payload=CASE WHEN $2='pending' THEN payload ELSE '{}' END,policy=CASE WHEN $2='pending' THEN policy ELSE '{}' END WHERE id=$1`, [row.id, status, result.code, 15 * 2 ** row.attempts]);
        if (status === 'invalid') await q('DELETE FROM native_devices WHERE id=$1 AND token=$2', [device.id, device.token]);
      }
      await q(`DELETE FROM native_deliveries WHERE created_at<now()-interval '7 days'`);
    } finally { running = false; }
  }
  async function exchangeAppleCode(code, env = process.env) {
    if (!code || typeof code !== 'string') return null;
    const creds = await appleClientSecret(audiences('apple')[0] || 'app.lebodads', env);
    if (!creds) return null;
    try {
      const r = await fetchImpl('https://appleid.apple.com/auth/token', {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: creds.clientId, client_secret: creds.secret, code, grant_type: 'authorization_code' }),
      });
      if (!r.ok) return null;
      const data = await r.json().catch(() => ({}));
      return typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null;
    } catch {
      return null;
    }
  }
  async function revokeUser(userId, env = process.env) {
    const rows = await q(`SELECT refresh_token FROM native_identities WHERE user_id=$1 AND provider='apple' AND refresh_token IS NOT NULL`, [userId]);
    if (!rows.length) return;
    const creds = await appleClientSecret(audiences('apple')[0] || 'app.lebodads', env);
    if (!creds) throw new Error('Apple token revocation is not configured.');
    for (const row of rows) {
      const r = await fetchImpl('https://appleid.apple.com/auth/revoke', {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: creds.clientId, client_secret: creds.secret, token: row.refresh_token, token_type_hint: 'refresh_token' }),
      });
      if (!r.ok && r.status >= 500) throw new Error('Could not revoke your Sign in with Apple grant right now. Please try again.');
    }
  }
  return { challenge, identity, enqueue, drain, exchangeAppleCode, revokeUser };
}
