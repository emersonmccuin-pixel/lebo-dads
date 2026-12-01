import {test, expect, request} from '@playwright/test';

// On phones a tap also fires a click a moment later; it must not close what the tap just opened.
test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in and sample events.');
test.use({hasTouch: true, isMobile: true, viewport: {width: 412, height: 915}});

test('tapping an event pin on the map with a finger opens the event and it stays open', async ({page, baseURL}) => {
  const ctx = await request.newContext({baseURL, extraHTTPHeaders: {'x-lebo': '1'}});
  await ctx.post('/api/auth/dev', {data: {name: 'tapper'}}).then(async r => { if (!r.ok()) { await ctx.post('/api/auth/dev', {data: {name: 'admin'}}); } });
  await ctx.patch('/api/me', {data: {onboarded: true}});
  const me = (await (await ctx.get('/api/me')).json()).me;
  const mine = ((await (await ctx.get('/api/posts')).json()).posts || []).some(p => p.townId === 'tfix1' && p.author.id === me.id);
  if (!mine) await ctx.post('/api/town/tfix1/going', {data: {visibility: 'friends'}});
  await page.context().addCookies((await ctx.storageState()).cookies);
  await page.addInitScript(() => localStorage.setItem('lebo-welcome-hidden', '1'));
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');
  for (const close of await page.locator('.modal:not([hidden]) [data-close]').all()) if (await close.isVisible()) await close.click();
  await page.locator('#hpCalendar').tap();
  await page.locator('#hpFeed .tev').filter({hasText: 'Beverly'}).getByRole('button', {name: /going/}).tap();
  await page.locator('#evLinks').getByRole('button', {name: 'Show on map'}).tap();
  await expect(page.locator('#planDetailModal')).toBeHidden();
  await page.locator('#popX').tap().catch(() => {});
  // "Show on map" centers the event; at this phone size its pin lands here
  let opened = false;
  for (const [x, y] of [[206, 440], [206, 436], [206, 444], [204, 432]]) { await page.touchscreen.tap(x, y); await page.waitForTimeout(700);
    if (await page.locator('#planDetailModal').isVisible()) { opened = true; break; } }
  expect(opened).toBe(true);
  await page.waitForTimeout(500);
  await expect(page.locator('#planDetailModal')).toBeVisible(); // still open after the follow-up click
  await expect(page.locator('#planDetailTitle')).toHaveText(/Beverly Brite Night|Poker night/); // other tests may leave a plan pin nearby
});
