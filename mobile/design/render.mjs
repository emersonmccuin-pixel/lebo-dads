import sharp from 'sharp';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
process.chdir(resolve(import.meta.dirname,'../..'));
const icon=await readFile('mobile/design/app-icon.svg');
for(const [density,size] of Object.entries({mdpi:48,hdpi:72,xhdpi:96,xxhdpi:144,xxxhdpi:192})) {
  for(const name of ['ic_launcher','ic_launcher_round']) await sharp(icon).resize(size,size).png().toFile(`android/app/src/main/res/mipmap-${density}/${name}.png`);
}
await sharp(icon).resize(1024,1024).png().toFile('ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png');
await sharp(icon).resize(512,512).png().toFile('mobile/design/app-icon.png');
const iconData='data:image/svg+xml;base64,'+icon.toString('base64');
const card=(y,label,title,body,action)=>`<rect x="408" y="${y}" width="614" height="145" rx="22" fill="#fffaf1"/><image href="${iconData}" x="430" y="${y+14}" width="24" height="24"/><text x="477" y="${y+30}" font-size="13" fill="#596172">Lebo Dads · ${label} · now</text><text x="432" y="${y+65}" font-size="20" font-weight="600">${title}</text><text x="432" y="${y+93}" font-size="16" fill="#596172">${body}</text><text x="432" y="${y+124}" font-size="13" font-weight="600">${action} →</text>`;
const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="760" viewBox="0 0 1080 760"><rect width="1080" height="760" fill="#eee7d9"/><g font-family="Arial,sans-serif" fill="#1f2a44"><text x="56" y="64" font-size="32" font-weight="700">A familiar face in your neighborhood.</text><text x="56" y="98" font-size="17" fill="#596172">Lebo Dads · app identity and notification design</text><image href="${iconData}" x="76" y="170" width="230" height="230"/><text x="76" y="444" font-size="26" font-weight="700">Lebo Dads</text><text x="76" y="478" font-size="17">A conversation. A dad and kid.</text><text x="76" y="505" font-size="17">One recognizable mark.</text><text x="76" y="568" font-size="14" fill="#596172">Navy / warm cream</text><text x="76" y="593" font-size="14" fill="#596172">Simplified white status-bar icon</text>${card(153,'Message','Mike R.','Coffee at the park this weekend?','Open conversation')}${card(318,'Discussion','Weekend ideas around South Park','Alex P. · What are your favorite places with the kids?','Open discussion')}${card(483,'Plan','Playground meetup','Saturday, 10:00 AM · South Park','View plan')}<text x="56" y="702" font-size="14" fill="#596172">Illustrative content. Action labels appear inside the app; tap a phone alert to open it.</text><text x="56" y="726" font-size="14" fill="#596172">Android controls the system notification layout and lock-screen privacy.</text></g></svg>`;
await writeFile('mobile/design/notification-design.svg',svg);
await sharp(Buffer.from(svg)).png().toFile('mobile/design/notification-design.png');
console.log('Rendered Android/iOS icons and notification design board.');
