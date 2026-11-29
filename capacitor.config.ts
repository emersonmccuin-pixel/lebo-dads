import type { CapacitorConfig } from '@capacitor/cli';
import {readFileSync} from 'node:fs';
const nativeBuild=JSON.parse(readFileSync('mobile/native-build.json','utf8'));
const updateKey=readFileSync('mobile/update-public.pem','utf8');

const config: CapacitorConfig = {
  appId: process.env.LEBO_APP_ID || 'app.lebodads.preview',
  appName: process.env.LEBO_APP_ID ? 'Lebo Dads' : 'Lebo Dads Preview',
  webDir: 'dist',
  server: { androidScheme: 'https' },
  ios: { contentInset: 'automatic' },
  plugins: {
    LiveUpdate: {defaultChannel:nativeBuild.compatibility,publicKey:updateKey,readyTimeout:60000,autoBlockRolledBackBundles:true,autoDeleteBundles:true,autoUpdateStrategy:'none'},
    PushNotifications: { presentationOptions: ['badge', 'sound', 'banner', 'list'] },
    SocialLogin: { providers: { google: true, apple: true, facebook: false, twitter: false } },
  },
};
export default config;
