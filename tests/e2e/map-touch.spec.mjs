import {test, expect, request} from '@playwright/test';

// On phones a tap also fires a click a moment later; it must not close what the tap just opened.
test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in.');
test.use({hasTouch: true, isMobile: true, viewport: {width: 412, height: 915}});

test('tapping a plan pin on the map with a finger opens the plan and it stays open', async ({page, baseURL}) => {
  const ctx = await request.newContext({baseURL, extraHTTPHeaders: {'x-lebo': '1'}});
  await ctx.post('/api/auth/dev', {data: {name: 'tapper'}}).then(async r => { if (!r.ok()) { await ctx.post('/api/auth/dev', {data: {name: 'admin'}}); } });
  await ctx.patch('/api/me', {data: {onboarded: true}});
  const title = 'Tap Test Meetup';
  const existing = ((await (await ctx.get('/api/posts')).json()).posts || []).find(p => p.title === title);
  if (!existing) {
    await ctx.post('/api/posts', {data: {kind: 'joinme', title, place: {label: 'Uptown Spot', x: 3100, y: 2400}, visibility: 'public'}});
  }
  await page.context().addCookies((await ctx.storageState()).cookies);
  await page.addInitScript(() => localStorage.setItem('lebo-welcome-hidden', '1'));
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');
  for (const close of await page.locator('.modal:not([hidden]) [data-close]').all()) if (await close.isVisible()) await close.click();

  await page.locator('#hpFeed .tev').filter({hasText: title}).first().getByRole('button', {name: /Manage plan|View plan|going/i}).tap();
  await page.locator('#evLinks').getByRole('button', {name: 'Show on map'}).tap();
  await expect(page.locator('#planDetailModal')).toBeHidden();
  await page.locator('#popX').tap().catch(() => {});
  await page.waitForTimeout(450);

  let opened = false;
  for (const [x, y] of [[206, 440], [206, 436], [206, 444], [206, 430], [206, 448], [206, 422]]) {
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(650);
    if (await page.locator('#planDetailModal').isVisible()) { opened = true; break; }
  }
  expect(opened).toBe(true);
  await page.waitForTimeout(500);
  await expect(page.locator('#planDetailModal')).toBeVisible();
});
