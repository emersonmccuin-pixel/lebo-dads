import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {nativeFingerprint} from './compatibility.mjs';
const root=resolve(import.meta.dirname,'..'); process.chdir(root);
const defaults=JSON.parse(await readFile('mobile/release-config.json'));
import {mobileEnvironment} from './environment.mjs';
const {name:environment,origin:apiBase}=mobileEnvironment();
const publicUrl=apiBase;
for(const raw of [apiBase,publicUrl]){const u=new URL(raw);if(u.protocol!=='https:' || u.username || u.password || u.pathname!=='/' || u.search || u.hash)throw Error('Mobile URLs must be HTTPS origins without credentials, paths, or query parameters.');}
if(process.env.LEBO_RELEASE==='1' && (!process.env.LEBO_APP_ID || process.env.LEBO_APP_ID.endsWith('.preview')))throw Error('Release builds require the confirmed LEBO_APP_ID.');
const config={environment,apiBase,publicUrl,linkOrigins:[...new Set([new URL(publicUrl).origin,'https://lebodads.com','https://www.lebodads.com'])],googleWebClientId:process.env.LEBO_GOOGLE_WEB_CLIENT_ID || defaults.googleWebClientId,googleIosClientId:process.env.LEBO_GOOGLE_IOS_CLIENT_ID || '',apnsEnvironment:process.env.LEBO_APNS_ENVIRONMENT || 'production'};
if(!['sandbox','production'].includes(config.apnsEnvironment))throw Error('Invalid APNs environment');
const output=resolve(root,'dist'); if(output!==root+'\\dist' && output!==root+'/dist')throw Error('Unexpected build directory');
await rm(output,{recursive:true,force:true}); await mkdir(output,{recursive:true}); await mkdir('artifacts',{recursive:true});
let page=await readFile('guide.html','utf8');
const sourcePage=page; // Data URLs also live inside the script extracted below.
const publicData=new Set(['map.json','buildings.json','hoods.json','bus.json','places.json',...[...sourcePage.matchAll(/data\/([a-zA-Z0-9_-]+\.(?:json|jpg|png|webp))/g)].map(m=>m[1])]);
const dataHashes={};for(const file of publicData)dataHashes[file]=createHash('sha256').update(await readFile('data/'+file)).digest('hex');
config.compatibility=await nativeFingerprint();
config.sourceSha256=createHash('sha256').update(sourcePage).digest('hex');
config.revision=createHash('sha256').update(sourcePage).update(await readFile('mobile/runtime.js')).update(await readFile('mobile/updates.js')).update(JSON.stringify(dataHashes)).update(JSON.stringify(config)).digest('hex').slice(0,16);
await writeFile('mobile/native-build.json',JSON.stringify({compatibility:config.compatibility}));
page=page.replace("catch { dadsBooting = false; renderAll(); return; } // no app server", "catch (error) { dadsBooting = false; console.error('Account bootstrap failed:',error.message); renderAll(); return; } // no app server");
const scripts=[...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if(scripts.length!==1)throw Error('Expected one app script in guide.html; review the build entry.');
page=page.replace(scripts[0][0],'<script type="module" src="/app.js"></script>');
page=page.replace(/<link[^>]+https:\/\/fonts\.(googleapis|gstatic)\.com[^>]*>/g,'');
await build({stdin:{contents:`import { boot } from './mobile/runtime.js';\nimport '@fontsource/young-serif/latin-400.css';\nimport '@fontsource/work-sans/latin-400.css';\nimport '@fontsource/work-sans/latin-600.css';\nawait boot(${JSON.stringify(config)});\n${scripts[0][1]}`,resolveDir:root,sourcefile:'mobile-entry.js'},bundle:true,format:'esm',target:['es2022'],outfile:'dist/app.js',loader:{'.woff2':'file','.woff':'file'},assetNames:'assets/[name]-[hash]',minify:false,metafile:true}).then(result=>writeFile('artifacts/build-meta.json',JSON.stringify(result.metafile)));
const csp=`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https://*.googleusercontent.com https://basemap.nationalmap.gov https://imagery.pasda.psu.edu; connect-src 'self' ${apiBase}; object-src 'none'; base-uri 'none'; form-action 'none'`;
await writeFile('dist/index.html',`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="theme-color" content="#1f2a44"><link rel="stylesheet" href="/app.css"><style>body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body>${page}</body></html>`);
await mkdir('dist/data',{recursive:true});
for(const file of publicData){
  await cp('data/'+file,'dist/data/'+file);
  const source=await readFile('data/'+file), packaged=await readFile('dist/data/'+file);
  if(!source.equals(packaged))throw Error('Packaged data differs: '+file);
  dataHashes[file]=createHash('sha256').update(source).digest('hex');
}
await cp('data/tiles','dist/data/tiles',{recursive:true});await cp('icon.svg','dist/icon.svg'); await cp('icon-192.png','dist/icon-192.png');
await writeFile('dist/build-info.json',JSON.stringify({environment,appId:process.env.LEBO_APP_ID || 'app.lebodads.preview',apiBase,publicUrl,apnsEnvironment:config.apnsEnvironment,compatibility:config.compatibility,revision:config.revision,builtAt:new Date().toISOString(),sourceSha256:createHash('sha256').update(sourcePage).digest('hex'),dataHashes},null,2));
console.log('Built packaged Lebo Dads assets from guide.html. Backend and uploads excluded.');
