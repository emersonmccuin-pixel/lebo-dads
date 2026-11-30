import {readFile} from 'node:fs/promises';
export async function mobileReleaseRoute(req,res,url,placesFile){
  const channel=/^\/mobile-release\/([a-f0-9]{32})\.json$/.exec(url)?.[1];
  if(!channel&&!['/mobile-release.json','/mobile-data/places.json'].includes(url)&&!/^\/mobile-releases\/release-[a-f0-9]{24}\.zip$/.test(url))return false;
  const origin=req.headers.origin;
  if(['https://localhost','capacitor://localhost'].includes(origin)){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');}
  if(req.method!=='GET'){res.writeHead(405);res.end();return true;}
  try{
    const places=url==='/mobile-data/places.json';
    const data=places?await placesFile():await readFile(channel?'release/channel-'+channel+'.json':url==='/mobile-release.json'?'release/latest.json':'release/'+url.split('/').at(-1));
    res.writeHead(200,{'Content-Type':url.endsWith('.zip')?'application/zip':'application/json','Cache-Control':url.endsWith('.zip')?'public, max-age=31536000, immutable':'no-store','X-Content-Type-Options':'nosniff'});res.end(data);
  }catch{res.writeHead(404,{'Cache-Control':'no-store'});res.end();}
  return true;
}
