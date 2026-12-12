import {mobileEnvironment} from './environment.mjs';
import {readFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
export async function nativeFingerprint(root=resolve(import.meta.dirname,'..')) {
  const hash=createHash('sha256');
  // Preserve installed production channels. Beta updates cannot use them.
  if(mobileEnvironment().name==='staging')hash.update('staging:');
  hash.update(process.env.LEBO_APP_ID || 'app.lebodads.preview');
  const add=async name=>{const data=await readFile(resolve(root,name));hash.update(name+'\0');hash.update(/\.(?:json|ts|java|kt|swift|xml|plist|entitlements|gradle|pem|xcprivacy|storyboard|xcconfig)$/.test(name)?data.toString().replace(/\r\n/g,'\n'):data);};
  const walk=async dir=>{for(const ent of (await readdir(resolve(root,dir),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
    if(['assets','public','capacitor.config.json','config.xml'].includes(ent.name))continue;
    const name=dir+'/'+ent.name;if(ent.isDirectory())await walk(name);else await add(name);
  }};
  const pkg=JSON.parse(await readFile(resolve(root,'package.json')));
  const lock=JSON.parse(await readFile(resolve(root,'package-lock.json')));
  for(const name of Object.keys(pkg.dependencies).filter(n=>/capacitor/.test(n)).sort())hash.update(name+':'+lock.packages['node_modules/'+name].version+'\n');
  for(const f of ['capacitor.config.ts','mobile/release-config.json','mobile/update-public.pem','android/app/build.gradle','android/variables.gradle'])await add(f);
  await walk('android/app/src/main');await walk('ios/App/App');
  return hash.digest('hex').slice(0,32);
}
