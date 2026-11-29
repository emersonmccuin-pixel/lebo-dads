import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: process.env.LEBO_APP_ID || 'app.lebodads.preview',
  appName: process.env.LEBO_APP_ID ? 'Lebo Dads' : 'Lebo Dads Preview',
  webDir: 'dist',
  server: { androidScheme: 'https' },
  ios: { contentInset: 'automatic' },
  plugins: {
    PushNotifications: { presentationOptions: ['badge', 'sound', 'banner', 'list'] },
    SocialLogin: { providers: { google: true, apple: true, facebook: false, twitter: false } },
  },
};
export default config;
