import {setupUpdates} from './updates.js';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { PushNotifications } from '@capacitor/push-notifications';
import { SecureStorage, KeychainAccess } from '@aparajita/capacitor-secure-storage';
import { SocialLogin } from '@capgo/capacitor-social-login';

export async function boot(config) {
  if (!Capacitor.isNativePlatform()) return;
  const platform=Capacitor.getPlatform(), originalFetch=window.fetch.bind(window);
  const suffix=config.environment==='staging'?'-staging':'';
  const sessionKey='lebo-session'+suffix, installationKey='lebo-installation'+suffix;
  await SecureStorage.setSynchronize(false);
  let session=await SecureStorage.get(sessionKey), epoch=0, pendingRoute=null, routeHandler=null, storageWrite=Promise.resolve();
  const writeSession=operation=>{storageWrite=storageWrite.catch(()=>{}).then(operation);return storageWrite;};
  const blobs=new Map();
  let installation=await SecureStorage.get(installationKey);
  if (!installation) { installation=crypto.randomUUID(); await SecureStorage.set(installationKey,installation,false,false,KeychainAccess.whenUnlockedThisDeviceOnly); }
  const endpoint=new URL(config.apiBase);
  const updates=config.compatibility?setupUpdates(config,originalFetch,App):null;
  const headersFor = extra => {
    const headers=new Headers(extra); headers.set('x-lebo','1'); headers.set('x-lebo-native','1');
    if(session)headers.set('Authorization',`Bearer ${session}`); return headers;
  };
  async function clearSession() {
    session=null; epoch++; await writeSession(()=>SecureStorage.remove(sessionKey));
    await PushNotifications.removeAllDeliveredNotifications().catch(()=>{});
    for(const promise of blobs.values()) { const url=await promise; if(url)URL.revokeObjectURL(url); } blobs.clear();
  }
  async function media(path) {
    if(!blobs.has(path)) {
      const started=epoch;
      if(blobs.size>=80){
        const oldestKey=blobs.keys().next().value;
        const oldestPromise=blobs.get(oldestKey);
        blobs.delete(oldestKey);
        Promise.resolve(oldestPromise).then(u=>{if(u)URL.revokeObjectURL(u);}).catch(()=>{});
      }
      const p=(async()=>{
        const r=await originalFetch(new URL(path,endpoint).href,{headers:headersFor(),credentials:'omit'});
        if(!r.ok){blobs.delete(path);return '';}
        const data=await r.blob(); if(started!==epoch){blobs.delete(path);return '';}
        return URL.createObjectURL(data);
      })().catch(()=>{blobs.delete(path);return '';});
      blobs.set(path,p);
    }
    return blobs.get(path);
  }
  async function hydrate(value) {
    if(typeof value==='string' && /^\/img\/[\w-]+$/.test(value))return media(value);
    if(Array.isArray(value))return Promise.all(value.map(hydrate));
    if(value && typeof value==='object')return Object.fromEntries(await Promise.all(Object.entries(value).map(async([k,v])=>[k,await hydrate(v)])));
    return value;
  }
  window.fetch=async(input,options={})=>{
    const url=new URL(typeof input==='string' ? input : input.url,location.href);
    if(url.origin===location.origin&&url.pathname==='/data/places.json') {
      // Dynamic places are public content. Never cache account API responses here.
      try {
        const cache=await caches.open('lebo-public-places-v1'),key=config.apiBase+'/mobile-data/places.json';
        const remote=originalFetch(key,{credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(4000)}).then(async r=>{
          if(!r.ok||!r.headers.get('content-type')?.includes('application/json'))throw Error('Places unavailable');
          await r.clone().json();await cache.put(key,r.clone());return r;
        });
        const saved=await cache.match(key);if(saved){void remote.catch(()=>{});return saved;}
        try{return await remote;}catch{return originalFetch(input,options);}
      }catch{return originalFetch(input,options);}
    }
    if(url.origin!==location.origin || !url.pathname.startsWith('/api/'))return originalFetch(input,options);
    const started=epoch;
    const r=await originalFetch(new URL(url.pathname+url.search,endpoint).href,{...options,headers:headersFor(options.headers),credentials:'omit',signal:options.signal || AbortSignal.timeout(20000)}).catch(error=>{console.error('Native API request failed',url.pathname,error.message);throw error;});
    if(!r.headers.get('content-type')?.includes('application/json'))return r;
    const data=await r.json();
    if(r.ok && data.sessionToken && started===epoch) {
      session=data.sessionToken;
      const saved=session;
      await writeSession(()=>SecureStorage.set(sessionKey,saved,false,false,KeychainAccess.whenUnlockedThisDeviceOnly));
      delete data.sessionToken;
    }
    if(r.ok && ['/api/logout','/api/logout-everywhere'].includes(url.pathname))await clearSession();
    if(r.status===401 && session && started===epoch && !url.pathname.includes('/auth/'))await clearSession();
    const result=await hydrate(data);
    return new Response(JSON.stringify(result),{status:r.status,headers:{'Content-Type':'application/json'}});
  };
  const request=async(path,body,method=body===undefined?'GET':'POST')=>{
    const r=await fetch(path,{method,headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const d=await r.json(); if(!r.ok)throw Error(d.error || 'Request failed.'); return d;
  };
  const receiveRoute = raw => {
    try {
      const route=typeof raw==='string'?JSON.parse(raw):raw;
      if(!route || typeof route!=='object')return;
      const clean={}; for(const key of ['dm','thread','post'])if(Number.isSafeInteger(+route[key])&&+route[key]>0)clean[key]=+route[key];
      if(typeof route.town==='string'&&/^[\w:.-]{1,120}$/.test(route.town))clean.town=route.town;
      if(['notifs','messages','board','happening','you','explore','friends'].includes(route.tab))clean.tab=route.tab;
      if(!Object.keys(clean).length)return; pendingRoute=clean; flushRoute();
    }catch{}
  };
  const flushRoute=()=>{if(pendingRoute && routeHandler?.(pendingRoute))pendingRoute=null;};
  async function linkUrl(raw) {
    try { const u=new URL(raw); if(!config.linkOrigins.includes(u.origin))return;
      const invite=u.searchParams.get('invite'); if(invite && /^[\w-]{1,40}$/.test(invite))localStorage.setItem('lebo-invite',JSON.stringify(invite));
      const go=new URLSearchParams(u.hash.slice(1)).get('go'); if(go)receiveRoute(go);
      window.dispatchEvent(new Event('lebo-native-resume'));
    }catch{}
  }
  await App.addListener('appUrlOpen',e=>linkUrl(e.url));
  await App.addListener('appStateChange',e=>{if(e.isActive){flushRoute();window.dispatchEvent(new Event('lebo-native-resume'));}});
  await App.addListener('backButton',()=>window.dispatchEvent(new Event('lebo-native-back')));
  const launch=await App.getLaunchUrl(); if(launch?.url)await linkUrl(launch.url);
  document.addEventListener('click',e=>{
    const a=e.target.closest('a[href]'); if(!a)return;
    const u=new URL(a.href,location.href);
    if(u.origin===location.origin && ['/privacy','/support'].includes(u.pathname)){e.preventDefault();Browser.open({url:new URL(u.pathname,config.publicUrl).href});}
    else if(['https:','http:'].includes(u.protocol)&&u.origin!==location.origin){e.preventDefault();Browser.open({url:u.href});}
  });
  let initialized=false;
  async function login(provider,invite='',link=false){
    if(!initialized){
      await SocialLogin.initialize({...(config.googleWebClientId?{google:{webClientId:config.googleWebClientId,iOSClientId:config.googleIosClientId,iOSServerClientId:config.googleWebClientId,mode:'online',skipAuthOnlyAuthorizationAfterSignIn:true}}:{}),...(platform==='ios'?{apple:{redirectUrl:''}}:{})});
      initialized=true;
    }
    const {nonce}=await request('/api/native/auth/challenge',{});
    let response;
    try {
      response=await SocialLogin.login({provider,options:{nonce,...(provider==='apple'?{scopes:['email','name']}:{})}});
    } catch (error) {
      if(platform==='android' && provider==='google' && /account reauth failed/i.test(error?.message ?? error)){
        throw Error('Google could not verify your account. Try again with the same Google account. If it keeps happening, tell the beta organizer you saw Google error 16.',{cause:error});
      }
      throw error;
    }
    if(!response.result?.idToken)throw Error('Sign-in did not return an identity token.');
    const authorizationCode=provider==='apple'?String(response.result?.authorizationCode||response.result?.accessToken?.token||''):'';
    return request(link?'/api/native/auth/link/apple':`/api/native/auth/${provider}`,{nonce,idToken:response.result.idToken,invite,...(authorizationCode?{authorizationCode}:{})});
  }
  let registering=null, registrationError='';
  await PushNotifications.addListener('pushNotificationActionPerformed',e=>receiveRoute(e.notification.data?.destination));
  await PushNotifications.addListener('pushNotificationReceived',()=>window.dispatchEvent(new Event('lebo-native-resume')));
  async function registerPush() {
    if(registering)return registering;
    registering=(async()=>{
      if(!session)throw Error('Sign in before enabling alerts.');
      const started=epoch;
      if(platform==='android')await PushNotifications.createChannel({id:'lebo-messages',name:'Messages and neighborhood activity',importance:4,sound:'default'});
      let success, failure, timer;
      try {
        const registered=new Promise((resolve,reject)=>{
          timer=setTimeout(()=>reject(Error('Phone registration timed out. Please retry.')),20000);
          success=PushNotifications.addListener('registration',async e=>{
            try {if(started!==epoch || !session)throw Error('Account changed. Please retry.');
              await request('/api/native/device',{id:installation,platform,environment:config.apnsEnvironment,token:e.value});
              registrationError='';resolve();
            }catch(err){reject(err);}
          });
          failure=PushNotifications.addListener('registrationError',()=>reject(Error('Phone notification registration failed.')));
        });
        await Promise.all([success,failure]); await Promise.all([PushNotifications.register(),registered]);
      }finally{clearTimeout(timer);await(await success)?.remove();await(await failure)?.remove();}
    })().catch(e=>{registrationError=e.message;throw e;}).finally(()=>{registering=null;});
    return registering;
  }
  async function renderPushCard(container) {
    container.hidden=false; container.replaceChildren();
    const title=document.createElement('h3');title.textContent='Phone notifications';container.append(title);
    const info=document.createElement('p');info.className='fine';container.append(info);
    const addButton=(label,fn)=>{const b=document.createElement('button');b.className='btn ghost';b.type='button';b.textContent=label;b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){info.textContent=e.message;}finally{b.disabled=false;}};container.append(b);};
    try {
      const permission=await PushNotifications.checkPermissions();
      const diagnostics=await request('/api/native/diagnostics');
      const enabled=permission.receive==='granted' && diagnostics.devices.some(d=>d.id===installation);
      info.textContent=registrationError || (enabled?'Alerts are enabled for this phone.':permission.receive==='denied'?'Notifications are blocked. Enable them in your phone settings.':'Choose whether this phone receives alerts.');
      if(enabled){
        addButton('Send a test',async()=>{await registerPush();const sent=await request('/api/native/push/test',{});info.textContent=`Test queued at ${new Date(sent.queuedAt).toLocaleTimeString()}. Check your phone, then refresh delivery status.`;});
        addButton('Turn off',async()=>{await request('/api/native/device',{id:installation},'DELETE');await SecureStorage.set('lebo-push-opt-in',false);await PushNotifications.unregister();await renderPushCard(container);});
      }else if(permission.receive!=='denied')addButton('Turn on alerts',async()=>{const p=await PushNotifications.requestPermissions();if(p.receive!=='granted')throw Error('Notifications were not allowed.');await registerPush();await SecureStorage.set('lebo-push-opt-in',true);await renderPushCard(container);});
      addButton('Refresh delivery status',async()=>{const d=await request('/api/native/diagnostics');const last=d.deliveries[0];info.textContent=last?`Last attempt: ${last.status}${last.provider_code?' ('+last.provider_code+')':''} at ${new Date(last.updated_at).toLocaleTimeString()}. Provider acceptance does not confirm phone display.`:'No recent delivery attempts for this phone.';});
    }catch(e){info.textContent=e.message;}
  }
  window.LEBO_NATIVE={
    publicUrl:config.publicUrl,clearSession,renderPushCard,login,platform,
    async ready(){
      await updates?.ready();
      const box=document.getElementById('mobileVersion');if(!box||!updates)return;
      box.hidden=false;const label=document.createElement('span'),button=document.createElement('button');
      const render=()=>{label.textContent='App '+updates.state.release+' · '+updates.state.status;};
      button.type='button';button.className='link';button.textContent='Check for updates';
      button.onclick=async()=>{button.disabled=true;await updates.check();render();button.disabled=false;};
      box.replaceChildren(label,document.createElement('br'),button);render();
    },updates,
    async enablePush(){const p=await PushNotifications.requestPermissions();if(p.receive!=='granted')throw Error('Notifications were not allowed.');await registerPush();await SecureStorage.set('lebo-push-opt-in',true);},
    setRouteHandler(handler){routeHandler=handler;flushRoute();},flushRoute,
    async resync(){flushRoute();if(session && await SecureStorage.get('lebo-push-opt-in') && (await PushNotifications.checkPermissions()).receive==='granted')await registerPush();},
    async renderLogin(container,finish,invite){
      container.replaceChildren();
      try{const available=await request('/api/native/config');
        for(const provider of ['google','apple']){
          if(!available[provider] || (provider==='apple' && platform!=='ios'))continue;
          if(provider==='google' && (!config.googleWebClientId || (platform==='ios'&&!config.googleIosClientId)))continue;
          const b=document.createElement('button');b.className='btn';b.type='button';
          if(provider==='apple'){
            b.style.cssText='background:#000;color:#fff;border-color:#000;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;font-weight:600';
            b.innerHTML='<svg width="16" height="16" viewBox="0 0 170 170" fill="currentColor" aria-hidden="true"><path d="M150.37 130.25c-2.45 5.66-5.35 10.87-8.71 15.66-4.58 6.53-8.33 11.05-11.22 13.56-4.48 4.12-9.28 6.23-14.42 6.35-3.69 0-8.14-1.05-13.32-3.18-5.19-2.12-9.97-3.17-14.34-3.17-4.58 0-9.49 1.05-14.75 3.17-5.26 2.13-9.5 3.24-12.74 3.35-4.35.13-9.13-1.9-14.34-6.08-3.69-3.03-7.61-7.82-11.77-14.37-5.93-9.36-10.72-20.19-14.38-32.47-3.66-12.28-5.49-23.59-5.49-33.92 0-12.56 3.14-23.09 9.42-31.59 4.91-6.77 11.17-12.01 18.77-15.72 7.6-3.71 15.77-5.67 24.51-5.88 3.91 0 9.05 1.22 15.42 3.63 6.37 2.41 10.46 3.63 12.26 3.63 1.34 0 5.87-1.43 13.57-4.29 7.7-2.86 14.19-4.05 19.47-3.57 14.42 1.16 25.27 6.84 32.54 17.04-12.89 7.82-19.22 18.77-19 32.85.22 10.97 4.13 20.1 11.74 27.38 5.26 5.01 11.41 8.15 18.45 9.43-1.48 4.46-3.09 8.75-4.82 12.88zM119.22 31.01c0 8.59-3.14 16.61-9.4 24.06-7.55 8.81-16.69 13.89-26.6 13.09-.13-1.05-.21-2.16-.21-3.33 0-8.24 3.59-17.06 10.77-25.02 3.43-3.93 7.79-7.2 13.08-9.81 5.29-2.61 10.29-4.05 15.01-4.31.19 1.79.28 3.56.28 5.32z"/></svg><span>Sign in with Apple</span>';
          }else{
            b.textContent='Continue with Google';
          }
          b.onclick=()=>finish(login(provider,invite()));container.append(b);
        }
        if(!container.children.length){const p=document.createElement('p');p.className='fine';p.textContent='Mobile sign-in is not configured for this preview yet.';container.append(p);}
      }catch{container.textContent='Cannot reach sign-in. Check your connection and retry.';}
    },
  };
}
