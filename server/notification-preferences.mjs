export const PREF_DEFAULTS = {dm:'anyone',events:'anyone',board:'anyone',replies:'anyone',chat:'anyone',joins:'anyone',friends:true,invites:true,reminders:true,updates:true,quiet:true,pushEvents:true,pushBoard:true,quietStart:21,quietEnd:7};
export const RECOMMENDED_PREFS = {...PREF_DEFAULTS,events:'hood',board:'hood',pushEvents:false,pushBoard:false,quietEnd:8};
export function validPref(key,value) {
  const d=PREF_DEFAULTS[key];
  return typeof d==='string'?['none','friends','hood','anyone'].includes(value):typeof d==='number'?Number.isInteger(value)&&value>=0&&value<=23:typeof d==='boolean'&&typeof value==='boolean';
}
export function prefsOf(raw) {
  let p={};try{p=JSON.parse(raw||'{}')||{};}catch{}
  if(typeof p!=='object'||Array.isArray(p))p={};
  for(const k of ['dm','replies','joins'])if(typeof p[k]==='boolean')p[k]=p[k]?'anyone':'none';
  if(!p.events&&('hoodEvents' in p||'friendPosts' in p))p.events=p.hoodEvents?'hood':p.friendPosts?'friends':'none';
  if(!p.board&&'hoodBoard' in p)p.board=p.hoodBoard?'hood':'friends';
  if(!p.chat && validPref('replies',p.replies))p.chat=p.replies;
  return Object.fromEntries(Object.entries(PREF_DEFAULTS).map(([k,d])=>[k,validPref(k,p[k])?p[k]:d]));
}
export function quietNow(p,date=new Date()) {
  const h=+new Intl.DateTimeFormat('en-US',{hour:'numeric',hourCycle:'h23',timeZone:'America/New_York'}).format(date);
  return p.quiet&&(p.quietStart===p.quietEnd || (p.quietStart<p.quietEnd?h>=p.quietStart&&h<p.quietEnd:h>=p.quietStart||h<p.quietEnd));
}
export const allowsPush=(p,kind,date)=>!quietNow(p,date)&&!(kind==='events'&&!p.pushEvents)&&!(kind==='board'&&!p.pushBoard);
