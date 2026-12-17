import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('native iOS/Android configs and UI guardrails stay intact', async () => {
  const plist = await readFile(new URL('../ios/App/App/Info.plist', import.meta.url), 'utf8');
  for (const key of ['NSLocationWhenInUseUsageDescription', 'NSCameraUsageDescription', 'NSPhotoLibraryUsageDescription', 'UIStatusBarStyleDarkContent']) {
    assert.ok(plist.includes(key), `Info.plist missing required key: ${key}`);
  }

  const manifest = await readFile(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.ok(manifest.includes('android:windowSoftInputMode="adjustResize"'), 'AndroidManifest missing adjustResize');
  assert.ok(manifest.includes('android.permission.POST_NOTIFICATIONS'), 'AndroidManifest missing POST_NOTIFICATIONS');

  const gradleProps = await readFile(new URL('../android/gradle/wrapper/gradle-wrapper.properties', import.meta.url), 'utf8');
  const m = /networkTimeout=(\d+)/.exec(gradleProps);
  assert.ok(m && Number(m[1]) >= 60000, 'Gradle wrapper networkTimeout should be at least 60000ms to avoid CI download timeouts');

  const guide = await readFile(new URL('../guide.html', import.meta.url), 'utf8');
  assert.equal(/\b(?:confirm|prompt)\(/.test(guide), false, 'guide.html should use appConfirm/appPrompt instead of browser confirm()/prompt()');
});
