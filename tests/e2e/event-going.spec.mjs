import {test, expect, request} from '@playwright/test';

// Uses the sample calendar events the local test server loads (TOWN_FIXTURE=1).
test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in and sample events.');
const headers = {'x-lebo': '1'};
const shot = (page, name) => page.screenshot({path: `test-results/${name}.png`});

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('lebo-welcome-hidden', '1'));
});

async function dad(baseURL, name, invite) {
  const ctx = await request.newContext({baseURL, extraHTTPHeaders: headers});
  const {me} = await (await ctx.post('/api/auth/dev', {data: {name, invite}})).json();
  await ctx.patch('/api/me', {data: {discoverable: true, onboarded: true}});
  return {ctx, me};
}

// admin with friends mike and dave; made once, since sign-ups are rate limited
let crewMade;
const crew = baseURL => (crewMade ||= makeCrew(baseURL));
async function makeCrew(baseURL) {
  const admin = await dad(baseURL, 'admin');
  const {code} = await (await admin.ctx.post('/api/invites', {data: {}})).json();
  const mike = await dad(baseURL, 'mike', code), dave = await dad(baseURL, 'dave', code);
  for (const f of [mike, dave]) { await admin.ctx.post('/api/friends/request', {data: {userId: f.me.id}}); await f.ctx.post('/api/friends/request', {data: {userId: admin.me.id}}); }
  return {admin, mike, dave};
}
// "I'm going" toggles, and test accounts persist between tests: only post when not already going
async function ensureGoing(who, id) {
  const mine = ((await (await who.ctx.get('/api/posts')).json()).posts || []).some(p => p.townId === id && p.author.id === who.me.id);
  if (!mine) await who.ctx.post(`/api/town/${id}/going`, {data: {visibility: 'friends'}});
}
const signInAs = async (page, who) => page.context().addCookies((await who.ctx.storageState()).cookies);

async function openCalendar(page, hash = 'tab=happening') {
  await page.goto('/#' + hash);
  await page.waitForLoadState('networkidle');
  for (const close of await page.locator('.modal:not([hidden]) [data-close]').all()) if (await close.isVisible()) await close.click();
  await page.locator('#hpCalendar').click();
  await expect(page.locator('#hpCalendar')).toHaveAttribute('aria-pressed', 'true');
}
const card = (page, title) => page.locator('#hpFeed .tev').filter({hasText: title});
const sheet = page => page.locator('#planDetailModal');

test('going to an event: tell picked friends, see the event screen, change your mind', async ({page, baseURL}) => {
  const {admin, mike, dave} = await crew(baseURL);
  await ensureGoing(mike, 'tfix1');
  await signInAs(page, admin);
  await openCalendar(page);

  await card(page, 'Beverly Brite Night').getByRole('button', {name: 'Details'}).click();
  await expect(sheet(page).locator('#planDetailTitle')).toHaveText('Beverly Brite Night');
  await expect(page.locator('#evFriends')).toContainText('mike');
  await expect(page.locator('#planDetailActions')).toContainText('I’m going');
  await expect(sheet(page).getByRole('button', {name: /Show me \+ meetup|Share to Board/})).toHaveCount(0);
  await shot(page, '1-event-not-going');

  await page.locator('#planDetailActions').getByRole('button', {name: 'I’m going'}).click();
  const going = page.locator('#goingModal');
  await expect(going.getByRole('heading', {name: 'Who should know you’re going?'})).toBeVisible();
  await going.locator('[data-gvis="selected"]').click();
  await page.locator('#goFriendList label').filter({hasText: 'dave'}).locator('input').check();
  await page.locator('#goNote').fill('Bringing the kids.');
  await expect(page.locator('#goSubmit')).toHaveText('Tell 1 friend');
  await page.locator('#goSubmit').click();

  await expect(page.locator('#evStatus')).toContainText('You’re going');
  await expect(page.locator('#evStatus')).toContainText('The friends you picked know');
  await expect(page.locator('#evChat')).toBeVisible();
  await page.locator('#planCommentText').fill('Meet at the coffee shop at 7?');
  await page.locator('#planCommentForm button[type=submit]').click();
  await expect(page.locator('#planComments')).toContainText('coffee shop');
  await shot(page, '2-event-going');

  const seen = async who => ((await (await who.ctx.get('/api/posts')).json()).posts || []).filter(p => p.townId === 'tfix1' && p.author.id === admin.me.id);
  expect((await seen(dave)).map(p => p.body)).toEqual(['Bringing the kids.']);
  expect(await seen(mike)).toEqual([]);

  // Change → everyone, then not going
  await page.locator('#evStatus').getByRole('button', {name: 'Change'}).click();
  await expect(going.getByRole('heading', {name: 'Who knows you’re going?'})).toBeVisible();
  await shot(page, '3-change');
  await going.locator('[data-gvis="friends"]').click();
  await page.locator('#goSubmit').click();
  await expect(page.locator('#evStatus')).toContainText('All your friends know');
  expect((await seen(mike)).length).toBe(1);
  await page.locator('#evStatus').getByRole('button', {name: 'Change'}).click();
  await page.locator('#goLeave').click();
  await expect(page.locator('#planDetailActions')).toContainText('I’m going');
  expect(await seen(mike)).toEqual([]);
});

test('send an event to a friend; it arrives as a card in Messages', async ({page, baseURL}) => {
  const {admin, mike, dave} = await crew(baseURL);
  await ensureGoing(mike, 'tfix1');
  await signInAs(page, admin);
  await openCalendar(page);
  await card(page, 'Beverly Brite Night').getByRole('button', {name: 'Details'}).click();
  await page.locator('#planDetailActions').getByRole('button', {name: 'Send to dads'}).click();
  const send = page.locator('#sendModal');
  await expect(send.locator('#sendItem')).toContainText('Beverly Brite Night');
  await expect(send.getByLabel('Send to mike')).toBeDisabled(); // already going
  await send.getByLabel('Send to dave').check();
  await page.locator('#sendNote').fill('Kids would love this. Want to go?');
  await expect(page.locator('#sendGo')).toHaveText('Send to dave');
  await shot(page, '4-send');
  await page.locator('#sendGo').click();
  await expect(send).toBeHidden();

  const {convos} = await (await dave.ctx.get('/api/dm')).json();
  expect(convos[0].last).toBe('Kids would love this. Want to go?');
  const chat = await (await dave.ctx.get('/api/dm/' + convos[0].id)).json();
  expect(chat.messages.at(-1).share).toMatchObject({kind: 'town', id: 'tfix1', title: 'Beverly Brite Night'});

  await page.context().clearCookies();
  await signInAs(page, dave);
  await page.goto('about:blank');
  await page.goto('/#go=' + encodeURIComponent(JSON.stringify({dm: convos[0].id})));
  const msgCard = page.locator('.msg-share').filter({hasText: 'Beverly Brite Night'});
  await expect(msgCard).toBeVisible();
  await shot(page, '5-message-card');
  await msgCard.getByRole('button', {name: 'See event'}).click();
  await expect(sheet(page).locator('#planDetailTitle')).toHaveText('Beverly Brite Night');
});

test('a friend’s profile shows what he’s going to, and opens the event', async ({page, baseURL}) => {
  const {admin, mike} = await crew(baseURL);
  await ensureGoing(mike, 'tfix2');
  await ensureGoing(admin, 'tfix2');
  await signInAs(page, admin);
  await openCalendar(page);
  await card(page, 'Winter Story Walk').getByRole('button', {name: 'You’re going ✓'}).click();
  await page.locator('#planParticipants').getByRole('button', {name: 'mike’s profile'}).click();
  const row = page.locator('#profileModal .prof-go').filter({hasText: 'Winter Story Walk'});
  await expect(row).toContainText('You’re going too ✓');
  await shot(page, '6-profile-going-to');
  await row.click();
  await expect(sheet(page).locator('#planDetailTitle')).toHaveText('Winter Story Walk');
});

test('signed out: keep an event to yourself and add it to a calendar', async ({page}) => {
  await openCalendar(page);
  await card(page, 'Winter Story Walk').getByRole('button', {name: 'Details'}).click();
  await page.locator('#evLinks').getByRole('button', {name: 'Add to calendar'}).click();
  await expect(page.locator('#evCal a')).toHaveText(['Google', 'Apple', 'Outlook / other']);
  await page.locator('#planDetailActions').getByRole('button', {name: 'I’m going'}).click();
  await expect(page.locator('#goSignInNote')).toBeVisible();
  await page.locator('#goingModal [data-gvis="me"]').click();
  await page.locator('#goSubmit').click();
  await expect(page.locator('#evStatus')).toContainText('Just you');
  await page.locator('#planDetailModal [data-close]').click();
  await expect(card(page, 'Winter Story Walk').getByRole('button', {name: 'Going (just me) ✓'})).toBeVisible();

  const ics = await page.request.get('/api/town/tfix2/calendar.ics');
  expect(ics.headers()['content-type']).toContain('text/calendar');
  expect(await ics.text()).toContain('SUMMARY:Winter Story Walk');
});

test('a host sees a clean plan screen with edit and cancel tucked in a menu', async ({page, baseURL}) => {
  const {admin} = await crew(baseURL);
  await signInAs(page, admin);
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');
  for (const close of await page.locator('.modal:not([hidden]) [data-close]').all()) if (await close.isVisible()) await close.click();
  const d = new Date(Date.now() + 2 * 864e5); d.setHours(20, 0, 0, 0); const p2 = x => String(x).padStart(2, '0');
  await page.locator('#newPost').click();
  await page.locator('#composer button:has(b)').filter({hasText: /later/i}).first().click();
  await page.locator('#pfTitle').fill('Poker night');
  await page.locator('#pfStart').fill(`${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T20:00`);
  await page.getByRole('button', {name: /Next: where/}).click();
  await page.locator('#pfPlace').pressSequentially('710 Washington');
  await page.locator('#pfPlaceRes button').first().click();
  await page.locator('#cmpNext2').click();
  await page.locator('[data-vis="friends"]').click();
  await page.getByRole('button', {name: /^Post plan$/}).click();
  const s = page.locator('#planDetailModal');
  await expect(s.locator('#planDetailTitle')).toHaveText('Poker night');
  await expect(page.locator('#evStatus')).toContainText('You’re hosting');
  await expect(page.locator('#planDetailActions')).toContainText('Invite more dads');
  await page.locator('#evMenuBtn').click();
  await expect(page.locator('#evMenu')).toContainText('Cancel plan');
  await shot(page, '7-host-plan');
});
