import {test, expect, request} from '@playwright/test';

// Uses the sample calendar events the local test server loads (TOWN_FIXTURE=1).
test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in and sample events.');
const headers = {'x-lebo': '1'};

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('lebo-welcome-hidden', '1'));
});

async function dad(baseURL, name, invite) {
  const ctx = await request.newContext({baseURL, extraHTTPHeaders: headers});
  const {me} = await (await ctx.post('/api/auth/dev', {data: {name, invite}})).json();
  await ctx.patch('/api/me', {data: {discoverable: true, onboarded: true}});
  return {ctx, me};
}

async function openCalendarEvent(page, title) {
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');
  for (const close of await page.locator('.modal:not([hidden]) [data-close]').all()) if (await close.isVisible()) await close.click();
  await page.locator('#hpCalendar').click();
  await expect(page.locator('#hpCalendar')).toHaveAttribute('aria-pressed', 'true');
  return page.locator('#hpFeed .tev').filter({hasText: title});
}

test('a dad says he is going and tells only the friend he picks', async ({page, baseURL}) => {
  const admin = await dad(baseURL, 'admin');
  const {code} = await (await admin.ctx.post('/api/invites', {data: {}})).json();
  const mike = await dad(baseURL, 'mike', code), dave = await dad(baseURL, 'dave', code);
  for (const f of [mike, dave]) { await admin.ctx.post('/api/friends/request', {data: {userId: f.me.id}}); await f.ctx.post('/api/friends/request', {data: {userId: admin.me.id}}); }
  await page.context().addCookies((await admin.ctx.storageState()).cookies);

  const card = await openCalendarEvent(page, 'Beverly Brite Night');
  await expect(card.getByRole('button', {name: 'I’m going'})).toBeVisible();
  await expect(card.getByRole('button', {name: 'Save'})).toHaveCount(0);
  await card.getByRole('button', {name: 'I’m going'}).click();

  const modal = page.locator('#goingModal');
  await expect(modal.getByRole('heading', {name: /Who should know/})).toBeVisible();
  await modal.locator('[data-gvis="selected"]').click();
  await expect(page.locator('#goSubmit')).toHaveText('Pick at least one friend');
  await page.locator('#goFriendList label').filter({hasText: 'mike'}).locator('input').check();
  await page.locator('#goNote').fill('Bringing the kids.');
  await expect(page.locator('#goSubmit')).toHaveText('Tell 1 friend');
  await page.screenshot({path: 'test-results/going-pick-friends.png'});
  await page.locator('#goSubmit').click();

  await expect(modal.getByRole('heading', {name: 'You’re going ✓'})).toBeVisible();
  await expect(page.locator('#goDoneText')).toContainText('the friends you picked');
  await expect(page.locator('#goCal a')).toHaveText(['Google', 'Apple', 'Outlook / other']);
  await expect(page.locator('#goCal a').first()).toHaveAttribute('href', /calendar\.google\.com.*Beverly/);
  await page.screenshot({path: 'test-results/going-done.png'});
  await page.locator('#goDone').click();
  await expect(card.getByRole('button', {name: 'You’re going ✓'})).toBeVisible();

  const seen = async who => ((await (await who.ctx.get('/api/posts')).json()).posts || []).filter(p => p.townId === 'tfix1');
  expect((await seen(mike)).map(p => p.body)).toEqual(['Bringing the kids.']);
  expect(await seen(dave)).toEqual([]);

  // Change of heart
  await card.getByRole('button', {name: 'You’re going ✓'}).click();
  await page.locator('#goManage').getByRole('button', {name: 'I’m not going anymore'}).click();
  await expect(modal).toBeHidden();
  await expect(card.getByRole('button', {name: 'I’m going'})).toBeVisible();
  expect(await seen(mike)).toEqual([]);
});

test('a signed-out visitor can keep an event to himself and add it to a calendar', async ({page}) => {
  const card = await openCalendarEvent(page, 'Winter Story Walk');
  await card.getByRole('button', {name: 'Details'}).click();
  await expect(card.locator('.ev-more')).toContainText('Add to calendar');
  await page.screenshot({path: 'test-results/event-details.png'});
  await card.getByRole('button', {name: 'I’m going'}).click();
  await expect(page.locator('#goSignInNote')).toBeVisible();
  await page.locator('#goingModal [data-gvis="me"]').click();
  await page.locator('#goSubmit').click();
  await expect(page.locator('#goDoneText')).toHaveText('It’s in My plans. Nobody was told.');
  await page.locator('#goDone').click();
  await expect(card.getByRole('button', {name: 'Going (just me) ✓'})).toBeVisible();

  const ics = await page.request.get('/api/town/tfix2/calendar.ics');
  expect(ics.headers()['content-type']).toContain('text/calendar');
  const text = await ics.text();
  expect(text).toContain('SUMMARY:Winter Story Walk');
  expect(text).toMatch(/DTSTART:\d{8}T\d{6}Z/);
});
