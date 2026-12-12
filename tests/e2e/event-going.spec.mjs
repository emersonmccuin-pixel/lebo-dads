import {test, expect, request} from '@playwright/test';

test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in.');
const headers = {'x-lebo': '1'};

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('lebo-welcome-hidden', '1'));
});

async function dad(baseURL, name, invite, primaryHood = null) {
  const ctx = await request.newContext({baseURL, extraHTTPHeaders: headers});
  const {me} = await (await ctx.post('/api/auth/dev', {data: {name, invite}})).json();
  await ctx.patch('/api/me', {data: {discoverable: true, onboarded: true, ...(primaryHood ? {primaryHood} : {})}});
  return {ctx, me: (await (await ctx.get('/api/me')).json()).me};
}

let crewMade;
const crew = baseURL => (crewMade ||= makeCrew(baseURL));
async function makeCrew(baseURL) {
  const admin = await dad(baseURL, 'admin', undefined, 'Uptown/Central Square');
  const {code} = await (await admin.ctx.post('/api/invites', {data: {}})).json();
  const mike = await dad(baseURL, 'mike', code, 'Uptown/Central Square'), dave = await dad(baseURL, 'dave', code, 'Sunset Hills');
  for (const f of [mike, dave]) {
    await admin.ctx.post('/api/friends/request', {data: {userId: f.me.id}});
    await f.ctx.post('/api/friends/request', {data: {userId: admin.me.id}});
  }
  return {admin, mike, dave};
}

const signInAs = async (page, who) => page.context().addCookies((await who.ctx.storageState()).cookies);
const card = (page, title) => page.locator('#hpFeed .tev').filter({hasText: title});
const sheet = page => page.locator('#planDetailModal');

test('home filters plans across Dads’ plans, Friends’ plans, and My neighborhoods, and lets a dad join and chat', async ({page, baseURL}) => {
  const {admin, mike} = await crew(baseURL);
  const planTitle = 'Uptown Coffee Meetup ' + Date.now().toString().slice(-4);
  const {id: postId} = await (await mike.ctx.post('/api/posts', {
    data: {kind: 'joinme', title: planTitle, place: {label: 'Uptown Coffee', x: 3500, y: 3500}, visibility: 'neighborhoods', neighborhoods: ['Uptown/Central Square']}
  })).json();

  await signInAs(page, admin);
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');

  // Visible in Dads' plans, Friends' plans, and My neighborhoods (admin's home neighborhood is Uptown)
  await expect(card(page, planTitle)).toBeVisible();
  await page.locator('#hpFriends').click();
  await expect(card(page, planTitle)).toBeVisible();
  await page.locator('#hpHoods').click();
  await expect(card(page, planTitle)).toBeVisible();

  await card(page, planTitle).getByRole('button', {name: 'View plan'}).click();
  await expect(sheet(page).locator('#planDetailTitle')).toHaveText(planTitle);
  await page.locator('#planDetailActions').getByRole('button', {name: 'Join plan'}).click();
  await expect(page.locator('#evStatus')).toContainText('You’re in');
  await expect(page.locator('#evChat')).toBeVisible();
  await page.locator('#planCommentText').fill('Be there in 10!');
  await page.locator('#planCommentForm button[type=submit]').click();
  await expect(page.locator('#planComments')).toContainText('Be there in 10!');

  // Leave plan
  await page.locator('#evStatus').getByRole('button', {name: 'Leave'}).click();
  await expect(page.locator('#planDetailActions')).toContainText('Join plan');

  // Clean up
  await mike.ctx.post(`/api/posts/${postId}/cancel`, {data: {reason: 'done'}});
});

test('send a plan to a friend; it arrives as a card in Messages', async ({page, baseURL}) => {
  const {admin, mike, dave} = await crew(baseURL);
  const planTitle = ' Playground Hangout ' + Date.now().toString().slice(-4);
  await mike.ctx.post('/api/posts', {
    data: {kind: 'joinme', title: planTitle.trim(), place: {label: 'Main Park', x: 3600, y: 3600}, visibility: 'public'}
  });

  await signInAs(page, admin);
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');
  await card(page, planTitle.trim()).getByRole('button', {name: 'View plan'}).click();
  await page.locator('#planDetailActions').getByRole('button', {name: 'Send to dads'}).click();
  const send = page.locator('#sendModal');
  await expect(send.locator('#sendItem')).toContainText(planTitle.trim());
  await send.getByLabel('Send to dave').check();
  await page.locator('#sendNote').fill('Want to join?');
  await page.locator('#sendGo').click();
  await expect(send).toBeHidden();

  const {convos} = await (await dave.ctx.get('/api/dm')).json();
  expect(convos[0].last).toBe('Want to join?');
  const chat = await (await dave.ctx.get('/api/dm/' + convos[0].id)).json();
  expect(chat.messages.at(-1).share).toMatchObject({kind: 'post', title: planTitle.trim()});

  await page.context().clearCookies();
  await signInAs(page, dave);
  await page.goto('about:blank');
  await page.goto('/#go=' + encodeURIComponent(JSON.stringify({dm: convos[0].id})));
  const msgCard = page.locator('.msg-share').filter({hasText: planTitle.trim()});
  await expect(msgCard).toBeVisible();
  await msgCard.getByRole('button', {name: 'See plan'}).click();
  await expect(sheet(page).locator('#planDetailTitle')).toHaveText(planTitle.trim());
});

test('a friend’s profile shows what he’s going to, and opens the plan', async ({page, baseURL}) => {
  const {admin, mike} = await crew(baseURL);
  const planTitle = 'Saturday Soccer ' + Date.now().toString().slice(-4);
  const {id} = await (await mike.ctx.post('/api/posts', {
    data: {kind: 'joinme', title: planTitle, place: {label: 'Middle School Field', x: 3800, y: 3800}, visibility: 'friends'}
  })).json();
  await admin.ctx.post(`/api/posts/${id}/rsvp`, {data: {going: true}});

  await signInAs(page, admin);
  await page.goto('/#tab=happening');
  await page.waitForLoadState('networkidle');
  await card(page, planTitle).getByRole('button', {name: /going/i}).click();
  await page.locator('#planParticipants').getByRole('button', {name: 'mike’s profile'}).click();
  const row = page.locator('#profileModal .prof-go').filter({hasText: planTitle});
  await expect(row).toContainText('You’re going too ✓');
  await row.click();
  await expect(sheet(page).locator('#planDetailTitle')).toHaveText(planTitle);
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
});
