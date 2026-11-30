import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
process.chdir(resolve(import.meta.dirname,'..'));
const appId=process.env.LEBO_APP_ID || 'app.lebodads.preview';
if(!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*){1,}$/.test(appId))throw Error('Invalid app identifier');
const iosClient=process.env.LEBO_GOOGLE_IOS_CLIENT_ID || '';
if(iosClient && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(iosClient))throw Error('Invalid iOS Google client ID');
let project=await readFile('ios/App/App.xcodeproj/project.pbxproj','utf8');
project=project.replace(/PRODUCT_BUNDLE_IDENTIFIER = [^;]+;/g,`PRODUCT_BUNDLE_IDENTIFIER = ${appId};`);
project=project.replace(/\s*CODE_SIGN_ENTITLEMENTS = [^;]+;/g,'').replace(/\s*LEBO_APNS_ENVIRONMENT = [^;]+;/g,'');
let target=0;
project=project.replace(/CODE_SIGN_STYLE = Automatic;/g,()=>`CODE_SIGN_STYLE = Automatic;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;\n\t\t\t\tLEBO_APNS_ENVIRONMENT = ${target++===0?'development':'production'};`);
await writeFile('ios/App/App.xcodeproj/project.pbxproj',project);
let plist=await readFile('ios/App/App/Info.plist','utf8');
plist=plist.replace(/<!-- LEBO GOOGLE START -->[\s\S]*?<!-- LEBO GOOGLE END -->\s*/g,'');
if(iosClient){const scheme=iosClient.split('.').reverse().join('.');plist=plist.replace(/<\/dict>\s*<\/plist>/,`<!-- LEBO GOOGLE START --><key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>${scheme}</string></array></dict></array><!-- LEBO GOOGLE END --></dict></plist>`);}
plist=plist.replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]+/,`$1${appId.endsWith('.preview')?'Lebo Dads Preview':'Lebo Dads'}`);
await writeFile('ios/App/App/Info.plist',plist);
console.log(`Configured native projects for ${appId}. ${iosClient?'Google callback configured.':'Google iOS client pending.'}`);
