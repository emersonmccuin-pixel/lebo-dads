import { nativeRequest, bearer, hash, audiences } from './native.mjs';

export async function nativeRoutes(req, res, url, { q, native, currentUser, body, send, fail, limited, signIn }) {
  if (!nativeRequest(req)) return fail(res,404,'Not found.');
  const method=req.method, user=await currentUser(req);
  if (url==='/api/native/config' && method==='GET') return send(res,200,{google:audiences('google').length>0,apple:audiences('apple').length>0});
  if (url==='/api/native/auth/challenge' && method==='POST') {
    if (limited(req,'native-challenge',10)) return fail(res,429,'Too many sign-in attempts.');
    return send(res,200,{nonce:await native.challenge(user?.id || null)});
  }
  const auth=/^\/api\/native\/auth\/(google|apple)$/.exec(url);
  const link=url==='/api/native/auth/link/apple' && method==='POST';
  if ((auth && method==='POST') || link) {
    if (limited(req,'native-auth',10)) return fail(res,429,'Too many sign-in attempts.');
    if (link && !user) return fail(res,401,'Please sign in first.');
    const b=await body(req), provider=link ? 'apple' : auth[1]; let identity;
    if (typeof b.idToken!=='string' || b.idToken.length>20000 || !/^[a-f0-9]{64}$/.test(b.nonce || '')) return fail(res,400,'Invalid sign-in.');
    try { identity=await native.identity(provider,b.idToken,b.nonce,user?.id || null); } catch { return fail(res,401,'Could not verify sign-in. Please try again.'); }
    const refreshToken = provider==='apple' && typeof b.authorizationCode==='string' && b.authorizationCode.length<=4096
      ? await native.exchangeAppleCode(b.authorizationCode.trim())
      : null;
    if (link) {
      const existing=(await q("SELECT user_id FROM native_identities WHERE provider='apple' AND (subject=$1 OR user_id=$2)",[identity.sub,user.id]))[0];
      if (existing) return fail(res,409,'This Apple identity or account is already linked.');
      await q("INSERT INTO native_identities(provider,subject,user_id,refresh_token) VALUES('apple',$1,$2,$3)",[identity.sub,user.id,refreshToken]); return send(res,200,{ok:true});
    }
    return signIn(req,res,identity,String(b.invite || '').slice(0,40),true,provider,refreshToken);
  }
  if (!user) return fail(res,401,'Please sign in.');
  const session=hash(bearer(req));
  if (url==='/api/native/device' && method==='POST') {
    const b=await body(req);
    if (!/^[0-9a-f-]{36}$/.test(b.id || '') || !['ios','android'].includes(b.platform) || !['sandbox','production'].includes(b.environment) || !/^[\w:.-]{20,4096}$/.test(b.token || '')) return fail(res,400,'Invalid device registration.');
    if (limited(req,'native-register-'+user.id,10)) return fail(res,429,'Please wait a minute.');
    await q(`DELETE FROM native_devices WHERE platform=$1 AND token=$2 AND id<>$3`,[b.platform,b.token,b.id]);
    await q(`INSERT INTO native_devices(id,user_id,session_token,platform,environment,token) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET user_id=$2,session_token=$3,platform=$4,environment=$5,token=$6,updated_at=now()`,[b.id,user.id,session,b.platform,b.environment,b.token]);
    return send(res,200,{ok:true});
  }
  if (url==='/api/native/device' && method==='DELETE') {
    const b=await body(req); await q('DELETE FROM native_devices WHERE id=$1 AND user_id=$2 AND session_token=$3',[String(b.id || '').slice(0,40),user.id,session]); return send(res,200,{ok:true});
  }
  if (url==='/api/native/diagnostics' && method==='GET') return send(res,200,{
    devices:await q('SELECT id,platform,environment,updated_at FROM native_devices WHERE user_id=$1 AND session_token=$2',[user.id,session]),
    deliveries:await q('SELECT n.event_id,n.status,n.attempts,n.provider_code,n.created_at,n.updated_at FROM native_deliveries n JOIN native_devices d ON d.id=n.device_id WHERE n.user_id=$1 AND d.session_token=$2 ORDER BY n.id DESC LIMIT 10',[user.id,session]),
  });
  if (url==='/api/native/push/test' && method==='POST') {
    if(limited(req,'native-test-'+user.id,3))return fail(res,429,'Wait a minute before another test.');
    const queuedAt=new Date().toISOString();
    const eventId=await native.enqueue(user.id,{test:true,title:'Lebo Dads test',body:'Sent '+queuedAt,link:{tab:'notifs'}});
    return send(res,200,{eventId,queuedAt});
  }
  return fail(res,404,'Not found.');
}
