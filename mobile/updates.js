import {LiveUpdate} from '@capawesome/capacitor-live-update';
export function eligibleRelease(manifest,channel,config,blocked=[]) {
  if(!manifest||manifest.schema!==1||manifest.compatibility!==channel||!/^release-[a-f0-9]{24}$/.test(manifest.bundleId)||blocked.includes(manifest.bundleId))return false;
  const url=new URL(manifest.url,config.apiBase);
  return url.origin===new URL(config.apiBase).origin&&url.pathname==='/mobile-releases/'+manifest.bundleId+'.zip'&&/^[a-f0-9]{64}$/.test(manifest.checksum)&&typeof manifest.signature==='string'&&manifest.signature.length>100;
}
export function setupUpdates(config,fetcher,app,plugin=LiveUpdate) {
  let checking=false,ready=false,lastCheck=0;
  const state={status:'Starting',release:config.revision||config.sourceSha256?.slice(0,12)||'Bundled'};
  const check=async()=>{
    if(!ready||checking)return;checking=true;lastCheck=Date.now();
    try{
      const [{channel},{bundleIds:blocked},{bundleId:current}]=await Promise.all([plugin.getChannel(),plugin.getBlockedBundles(),plugin.getCurrentBundle()]);
      const opts={credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(15000)};
      let r=/^[a-f0-9]{32}$/.test(channel||'')?await fetcher(config.apiBase+'/mobile-release/'+channel+'.json',opts):null;
      if(!r||r.status===404)r=await fetcher(config.apiBase+'/mobile-release.json',opts);
      if(!r.ok)throw Error('Update service unavailable');const m=await r.json();
      if(m.compatibility!==channel){state.status='A store update is needed for the latest version';return;}
      if(!eligibleRelease(m,channel,config,blocked)){state.status='Keeping the working version';return;}
      if(m.bundleId===current||(!current&&m.sourceSha256===config.sourceSha256&&m.revision===config.revision)){state.status='Up to date';return;}
      const {bundleIds}=await plugin.getBundles();
      if(!bundleIds.includes(m.bundleId)){state.status='Downloading update';await plugin.downloadBundle({bundleId:m.bundleId,url:m.url,checksum:m.checksum,signature:m.signature});}
      await plugin.setNextBundle({bundleId:m.bundleId});state.status='Update ready — it will open next time you restart the app';
    }catch(error){state.status='Using the saved version; updates will retry';console.info('Mobile update check:',error.message);}
    finally{checking=false;}
  };
  app.addListener('appStateChange',({isActive})=>{if(isActive&&Date.now()-lastCheck>15*60*1000)void check();});
  return {state,check,async ready(){
    if(ready)return;
    // This channel comes from native configuration, never from the downloaded bundle.
    const {channel}=await plugin.getChannel();
    if(channel!==config.compatibility){state.status='Incompatible update; restoring bundled version';await plugin.reset();await plugin.reload();return;}
    await plugin.ready();ready=true;state.status='Checking for updates';await check();
  }};
}
