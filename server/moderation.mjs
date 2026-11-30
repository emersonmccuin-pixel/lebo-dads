// Organizer-only tools. No home addresses, email addresses or unreported DMs.
export async function createModeration(q, {body, send, fail}) {
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_until TIMESTAMPTZ`);
  await q(`CREATE TABLE IF NOT EXISTS moderation_actions (
    id SERIAL PRIMARY KEY, actor_id INT REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL, target_type TEXT NOT NULL, target_id INT NOT NULL,
    reason TEXT NOT NULL, details JSONB NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const text = v => String(v ?? '').trim().slice(0, 500);
  const targets = {post:'posts',thread:'threads',reply:'replies',comment:'post_comments'};
  return async (req,res,url,u) => {
    if (!url.startsWith('/api/admin/moderation')) return false;
    const done=(code,data)=>{send(res,code,data);return true;};
    const bad=(code,msg)=>{fail(res,code,msg);return true;};
    if (!u?.is_admin) return bad(404,'Not found.');
    const sp=new URL(req.url,'http://local').searchParams;
    const before=Math.max(0,Number(sp.get('before'))||0);
    if(url==='/api/admin/moderation/members' && req.method==='GET') {
      const term=text(sp.get('q')).toLowerCase();
      const rows=await q(`SELECT id,display_name,is_admin,banned,suspended_until,created_at FROM users
        WHERE ($1='' OR strpos(lower(display_name),$1)>0) AND ($2::int=0 OR id<$2) ORDER BY id DESC LIMIT 51`,[term,before]);
      return done(200,{members:rows.slice(0,50),next:rows.length>50?rows[49].id:null});
    }
    if(url==='/api/admin/moderation/history' && req.method==='GET') {
      const rows=await q(`SELECT a.*,u.display_name AS actor FROM moderation_actions a LEFT JOIN users u ON u.id=a.actor_id
        WHERE ($1::int=0 OR a.id<$1) ORDER BY a.id DESC LIMIT 51`,[before]);
      return done(200,{actions:rows.slice(0,50),next:rows.length>50?rows[49].id:null});
    }
    if(url==='/api/admin/moderation/reports' && req.method==='GET') {
      const rows=await q(`SELECT r.id,r.reason,r.created_at,r.resolved,r.message_text,
        coalesce(r.user_id,c.user_id,rp.user_id,t.user_id,p.user_id) AS user_id,
        x.display_name AS reported_name, reporter.display_name AS reporter,
        CASE WHEN r.post_comment_id IS NOT NULL THEN 'comment' WHEN r.reply_id IS NOT NULL THEN 'reply'
          WHEN r.thread_id IS NOT NULL THEN 'thread' WHEN r.post_id IS NOT NULL THEN 'post' ELSE 'member' END AS target_type,
        coalesce(r.post_comment_id,r.reply_id,r.thread_id,r.post_id,r.user_id) AS target_id,
        coalesce(c.removed,rp.removed,t.removed,p.removed,false) AS removed,
        coalesce(p.title,t.title,x.display_name,'Reported message') AS title,
        left(coalesce(r.message_text,c.body,rp.body,t.body,p.body,''),2000) AS excerpt
        FROM reports r LEFT JOIN posts p ON p.id=r.post_id LEFT JOIN threads t ON t.id=r.thread_id
        LEFT JOIN replies rp ON rp.id=r.reply_id LEFT JOIN post_comments c ON c.id=r.post_comment_id
        LEFT JOIN users x ON x.id=coalesce(r.user_id,c.user_id,rp.user_id,t.user_id,p.user_id)
        LEFT JOIN users reporter ON reporter.id=r.reporter
        WHERE r.resolved=$1 AND ($2::int=0 OR r.id<$2) ORDER BY r.id DESC LIMIT 51`,[sp.get('resolved')==='true',before]);
      return done(200,{reports:rows.slice(0,50),next:rows.length>50?rows[49].id:null});
    }
    if(req.method!=='POST') return bad(404,'Not found.');
    const b=await body(req), id=Number(b.id), reason=text(b.reason);
    if(!Number.isSafeInteger(id)||id<1||reason.length<3) return bad(400,'Choose a valid target and give a reason (at least 3 characters).');
    if(url==='/api/admin/moderation/member') {
      const action=b.action;
      if(!['suspend','ban','restore'].includes(action)) return bad(400,'Unknown member action.');
      const days=Number(b.days);
      if(action==='suspend'&&![1,7,30].includes(days)) return bad(400,'Choose 1, 7 or 30 days.');
      // The update and its audit record commit together. Administrators cannot target administrators.
      const rows=await q(`WITH changed AS (
        UPDATE users SET banned=CASE WHEN $3='ban' THEN true WHEN $3='restore' THEN false ELSE banned END,
          suspended_until=CASE WHEN $3='suspend' THEN now()+($4::int * interval '1 day') ELSE NULL END
        WHERE id=$1 AND id<>$2 AND NOT is_admin RETURNING id,display_name,banned,suspended_until
      ), logged AS (INSERT INTO moderation_actions(actor_id,action,target_type,target_id,reason,details)
        SELECT $2,$3,'member',id,$5,jsonb_build_object('name',display_name,'until',suspended_until) FROM changed RETURNING id)
      SELECT * FROM changed`,[id,u.id,action,action==='suspend'?days:0,reason]);
      if(!rows.length) return bad(400,'This member is unavailable or is an organizer.');
      if(action!=='restore') await q(`DELETE FROM sessions WHERE user_id=$1`,[id]);
      return done(200,{member:rows[0]});
    }
    if(url==='/api/admin/moderation/content') {
      const table=targets[b.target]; if(!table||!['hide','restore'].includes(b.action)) return bad(400,'Unknown content action.');
      const rows=await q(`WITH changed AS (UPDATE ${table} SET removed=$1 WHERE id=$2 RETURNING id),
        logged AS (INSERT INTO moderation_actions(actor_id,action,target_type,target_id,reason)
          SELECT $3,$4,$5,id,$6 FROM changed RETURNING id) SELECT id FROM changed`,[b.action==='hide',id,u.id,b.action,b.target,reason]);
      return rows.length?done(200,{ok:true}):bad(404,'Content not found.');
    }
    if(url==='/api/admin/moderation/report') {
      if(!['resolve','reopen'].includes(b.action)) return bad(400,'Unknown report action.');
      const rows=await q(`WITH changed AS (UPDATE reports SET resolved=$1 WHERE id=$2 RETURNING id),
        logged AS (INSERT INTO moderation_actions(actor_id,action,target_type,target_id,reason)
          SELECT $3,$4,'report',id,$5 FROM changed RETURNING id) SELECT id FROM changed`,[b.action==='resolve',id,u.id,b.action,reason]);
      return rows.length?done(200,{ok:true}):bad(404,'Report not found.');
    }
    return bad(404,'Not found.');
  };
}
