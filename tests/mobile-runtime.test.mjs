import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

test('native fetch uses string URLs and login requests only identity access',async()=>{
 const calls=[],saved=new Map(); let loginOptions;
 const source=(await readFile(new URL('../mobile/runtime.js',import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm,'').replace('export async function boot','async function boot');
 const context={URL,Headers,Response,AbortSignal,crypto:webcrypto,console,setTimeout,clearTimeout,Event,
  location:{href:'https://localhost/',origin:'https://localhost'},document:{addEventListener(){}},addEventListener(){},dispatchEvent(){},
  Capacitor:{isNativePlatform:()=>true,getPlatform:()=> 'android'},
  SecureStorage:{setSynchronize:async()=>{},get:async k=>saved.get(k)||null,set:async(k,v)=>saved.set(k,v),remove:async k=>saved.delete(k)},KeychainAccess:{whenUnlockedThisDeviceOnly:1},
  App:{addListener:async()=>({remove:async()=>{}}),getLaunchUrl:async()=>null},Browser:{},PushNotifications:{addListener:async()=>({remove:async()=>{}}),removeAllDeliveredNotifications:async()=>{}},
  SocialLogin:{initialize:async o=>assert.equal(o.google.skipAuthOnlyAuthorizationAfterSignIn,true),login:async o=>{loginOptions=o;return {result:{idToken:'test-id-token'}};}},
  fetch:async(input,options)=>{assert.equal(typeof input,'string');calls.push({input,options});return Response.json(input.endsWith('/challenge')?{nonce:'abc'}:input.endsWith('/google')?{sessionToken:'a'.repeat(64),me:{id:1}}:{ok:true});}
 };context.window=context;vm.createContext(context);await vm.runInContext(source+';boot',context)({apiBase:'https://example.com',publicUrl:'https://example.com',linkOrigins:[],googleWebClientId:'test-client'});
 await context.LEBO_NATIVE.login('google');assert.equal(loginOptions.options.nonce,'abc');assert.equal('scopes' in loginOptions.options,false);assert.equal(saved.get('lebo-session'),'a'.repeat(64));
 await context.fetch('/api/me');assert.equal(calls.at(-1).input,'https://example.com/api/me');assert.equal(calls.at(-1).options.headers.get('Authorization'),'Bearer '+'a'.repeat(64));assert.equal(calls.at(-1).options.credentials,'omit');
 await context.LEBO_NATIVE.clearSession();assert.equal(saved.has('lebo-session'),false);
 const failure=Error('Google Sign-In failed: [16] Account reauth failed. See Logcat tag GoogleProvider');
 context.SocialLogin.login=async()=>{throw failure;};
 const before=calls.length;
 await assert.rejects(context.LEBO_NATIVE.login('google','test-invite'),err=>{
   assert.equal(err.cause,failure);
   assert.match(err.message,/Google error 16/);
   assert.doesNotMatch(err.message,/Logcat|GoogleProvider/);
   return true;
 });
 assert.deepEqual(calls.slice(before).map(c=>new URL(c.input).pathname),['/api/native/auth/challenge']);
 assert.equal(saved.has('lebo-session'),false);
 const retryStart=calls.length;
 context.SocialLogin.login=async({options})=>{
   assert.equal(options.nonce,'abc');
   return {result:{idToken:'second-account-test-token'}};
 };
 const invite='0123456789abcdef01234567';
 await context.LEBO_NATIVE.login('google',invite);
 assert.deepEqual(calls.slice(retryStart).map(c=>new URL(c.input).pathname),['/api/native/auth/challenge','/api/native/auth/google']);
 assert.deepEqual(JSON.parse(calls.at(-1).options.body),{nonce:'abc',invite,idToken:'second-account-test-token'});
 assert.equal(saved.get('lebo-session'),'a'.repeat(64));
 await context.LEBO_NATIVE.clearSession();
 context.SocialLogin.login=async()=>{throw Error('Cancelled');};
 await assert.rejects(context.LEBO_NATIVE.login('google'),/^Error: Cancelled$/);
});

test('failed bootstrap permits retry and concurrent calls share one attempt',async()=>{
 const page=await readFile(new URL('../guide.html',import.meta.url),'utf8');const start=page.indexOf('let dadsBooting = false;'),end=page.indexOf("$d('authAskInvite').onclick",start);assert.ok(start>=0&&end>start);
 let calls=0,fail;const context={DADS:{on:false},apiCall:()=>{calls++;return new Promise((_,reject)=>{fail=reject;});},renderAll(){}};vm.createContext(context);const boot=vm.runInContext(page.slice(start,end)+';dadsInit',context);
 const first=boot();await boot();assert.equal(calls,1);fail(Error('offline'));await first;const second=boot();assert.equal(calls,2);fail(Error('offline'));await second;
});
