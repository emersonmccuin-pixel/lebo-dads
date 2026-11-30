// Publishes a signed web-bundle update for each native app from the same source.
// The iPhone App Store app first; the Android preview last so it also owns the legacy /mobile-release.json.
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
const root=resolve(import.meta.dirname,'..');
const run=(script,env)=>execFileSync(process.execPath,[script],{cwd:root,stdio:'inherit',env:{...process.env,...env}});
const ios={LEBO_APP_ID:'app.lebodads',LEBO_GOOGLE_IOS_CLIENT_ID:'383089311841-90cd96kmvu8aqr69kinmfh0dq6pi7vcu.apps.googleusercontent.com'};
run('mobile/build.mjs',ios);run('mobile/publish.mjs',{...ios,LEBO_PUBLISH_LATEST:'0'});
run('mobile/build.mjs',{LEBO_APP_ID:'',LEBO_GOOGLE_IOS_CLIENT_ID:''});run('mobile/publish.mjs',{});
