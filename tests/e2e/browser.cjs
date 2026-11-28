'use strict';

// Repeatable browser E2E checks for the repaired auth pages and core flows.
// Uses the locally installed Chrome executable through playwright-core. No
// browser binaries are downloaded and no credentials are printed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { loadEnvironment, connectFromEnvironment } = require('../../scripts/db');

const ROOT = path.resolve(__dirname, '../..');
const OUTPUT = path.join(ROOT, 'test-results', 'e2e');
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3001';
const CHROME_PATH =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

let client = null;
const createdUserIds = [];

function log(message) {
  console.log(`  ${message}`);
}

function pass(message) {
  console.log(`PASS ${message}`);
}

async function request(pathname, options = {}) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const apiKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || '';
  assert(url && apiKey, 'Supabase public environment variables are required.');
  const response = await fetch(`${url}${pathname}`, {
    method: options.method || 'GET',
    headers: {
      apikey: apiKey,
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.prefer ? { Prefer: options.prefer } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

async function createConfirmedUser() {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `e2e_${suffix}@example.invalid`;
  const password = `E2e-${suffix}-Aa1!`;
  const signup = await request('/auth/v1/signup', {
    method: 'POST',
    body: { email, password, data: { full_name: 'Browser E2E' } },
  });
  assert(signup.status === 200 && signup.data?.user?.id, 'temporary user signup failed');
  createdUserIds.push(signup.data.user.id);

  let token = signup.data.access_token;
  if (!token) {
    await client.query(
      `update auth.users
          set email_confirmed_at = coalesce(email_confirmed_at, now()),
              confirmed_at = coalesce(confirmed_at, now()),
              confirmation_token = ''
        where id = $1`,
      [signup.data.user.id]
    );
    const signIn = await request('/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: { email, password },
    });
    assert(signIn.status === 200 && signIn.data?.access_token, 'temporary user sign-in failed');
    token = signIn.data.access_token;
  }
  return { email, password, token };
}

async function bootstrap(token) {
  const response = await request('/rest/v1/rpc/bootstrap_current_user', {
    method: 'POST',
    token,
    body: {},
  });
  assert(response.status === 200 && response.data?.active_workspace?.id, 'bootstrap failed');
  return response.data;
}

async function waitForTask(listId, token, taskName, predicate) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await request(
      `/rest/v1/tasks?list_id=eq.${listId}&task_name=eq.${encodeURIComponent(
        taskName
      )}&select=id,task_name,status`,
      { token }
    );
    const task = response.data?.[0];
    if (response.status === 200 && task && (!predicate || predicate(task))) {
      return task;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`task "${taskName}" did not reach the expected state`);
}

function attachDiagnostics(page, diagnostics) {
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
    if (message.type() === 'warning') diagnostics.consoleWarnings.push(message.text());
  });
  page.on('pageerror', (error) =>
    diagnostics.pageErrors.push(`${page.url()} :: ${error.message}`)
  );
  page.on('requestfailed', (requestFailed) => {
    const failure = requestFailed.failure()?.errorText || 'unknown failure';
    // The browser cancels in-flight RSC and Supabase reads when the test
    // navigates; those cancellations are not application failures.
    if (failure === 'net::ERR_ABORTED') return;
    diagnostics.failedRequests.push(`${requestFailed.method()} ${requestFailed.url()} ${failure}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      diagnostics.httpErrors.push({ status: response.status(), url: response.url() });
    }
  });
}

function assertNoErrors(diagnostics, label) {
  const expectedHttpError = ({ status, url }) => {
    if (status === 400 && url.includes('/auth/v1/token')) return true;
    if (status === 401 && url.includes('/auth/v1/user')) return true;
    if (diagnostics.phase !== 'post-logout') return false;
    return (
      (status === 403 && url.includes('/auth/v1/user')) ||
      (status === 401 && url.includes('/rest/v1/workspaces'))
    );
  };
  const unexpectedHttpErrors = diagnostics.httpErrors.filter(
    (entry) => !expectedHttpError(entry)
  );
  const appConsoleErrors = diagnostics.consoleErrors.filter(
    (message) => !message.startsWith('Failed to load resource:')
  );

  assert.deepEqual(diagnostics.pageErrors, [], `${label}: page errors`);
  assert.deepEqual(appConsoleErrors, [], `${label}: console errors`);
  assert.deepEqual(unexpectedHttpErrors, [], `${label}: unexpected HTTP errors`);
  assert.deepEqual(diagnostics.failedRequests, [], `${label}: failed requests`);
}

async function assertVisibleInViewport(page, selector, label, viewport) {
  const element = page.locator(selector).first();
  await element.waitFor({ state: 'visible' });
  const box = await element.boundingBox();
  assert(box, `${label}: no bounding box`);
  assert(box.y >= -1, `${label}: clipped at top (y=${box.y})`);
  assert(box.x >= -1, `${label}: off screen left (x=${box.x})`);
  assert(
    box.y + box.height <= viewport.height + 1,
    `${label}: clipped at bottom (bottom=${box.y + box.height}, viewport=${viewport.height})`
  );
  assert(
    box.x + box.width <= viewport.width + 1,
    `${label}: off screen right (right=${box.x + box.width}, viewport=${viewport.width})`
  );
  return box;
}

async function checkAuthLayout(browser, route, selectors, viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const diagnostics = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
  };
  attachDiagnostics(page, diagnostics);
  await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await assertVisibleInViewport(page, selectors.heading, `${route} heading`, viewport);
  for (const [label, selector] of Object.entries(selectors.fields)) {
    await assertVisibleInViewport(page, selector, `${route} ${label}`, viewport);
  }
  await assertVisibleInViewport(page, selectors.submit, `${route} submit`, viewport);
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `${route}: horizontal overflow ${overflow.scrollWidth} > ${overflow.innerWidth}`
  );
  assertNoErrors(diagnostics, route);
  const name = route === '/login' ? 'login' : 'signup';
  await page.screenshot({ path: path.join(OUTPUT, `${name}-${viewport.width}x${viewport.height}.png`) });
  log(`${name} ${viewport.width}x${viewport.height}: form fully visible`);
  await context.close();
}

async function checkPublicRoutes(browser) {
  const context = await browser.newContext({ viewport: VIEWPORTS[1] });
  const page = await context.newPage();
  const diagnostics = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
  };
  attachDiagnostics(page, diagnostics);

  await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/login$/, { timeout: 10000 });

  await page.goto(`${BASE_URL}/auth/error?message=Verification+failed`, {
    waitUntil: 'domcontentloaded',
  });
  await page.getByText('Sign-in problem', { exact: true }).waitFor({ timeout: 10000 });
  const errorMessage = await page.locator('p.text-red-600').innerText();
  assert(errorMessage.trim().length > 0, 'auth error page did not show a message');

  await page.goto(`${BASE_URL}/auth/callback`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/auth\/error\?message=/, { timeout: 10000 });

  await page.goto(`${BASE_URL}/auth/confirm`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/auth\/error\?message=/, { timeout: 10000 });

  assertNoErrors(diagnostics, 'public routes');
  pass('/, /auth/error, /auth/callback, and /auth/confirm public behavior');
  await context.close();
}

async function checkSignupForm(browser) {
  const context = await browser.newContext({ viewport: VIEWPORTS[1] });
  const page = await context.newPage();
  const diagnostics = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
  };
  attachDiagnostics(page, diagnostics);

  await page.goto(`${BASE_URL}/signup`, { waitUntil: 'domcontentloaded' });
  await page.click('button[type="submit"]');
  assert(
    (await page.locator('text=/required|must|enter/i').count()) > 0,
    'signup required-field validation did not appear'
  );

  await page.fill('#fullName', 'Browser E2E Signup');
  await page.fill('#login-email', 'not-an-email');
  await page.fill('#login-password', 'short');
  await page.click('button[type="submit"]');
  assert(
    (await page.locator('text=/valid email|at least|must/i').count()) > 0,
    'signup email/password validation did not appear'
  );

  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `signup_e2e_${suffix}@example.invalid`;
  await page.fill('#login-email', email);
  await page.fill('#login-password', `Signup-${suffix}-Aa1!`);
  await page.click('button[type="submit"]');
  await page.waitForFunction(
    () =>
      /\/home$/.test(window.location.pathname) ||
      /check your email|account created successfully/i.test(document.body.innerText),
    null,
    { timeout: 15000 }
  );

  const match = await client.query('select id from auth.users where email = $1', [email]);
  if (match.rowCount) createdUserIds.push(match.rows[0].id);

  assertNoErrors(diagnostics, 'signup form');
  pass('signup validation and Supabase signup response');
  await context.close();
}

async function runAuthAndCoreFlow(browser, user, ids) {
  const context = await browser.newContext({ viewport: VIEWPORTS[1] });
  const page = await context.newPage();
  const diagnostics = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
  };
  attachDiagnostics(page, diagnostics);

  await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
  await page.click('button[type="submit"]');
  assert(
    (await page.locator('text=/required|must|enter/i').count()) > 0,
    'required-field validation did not appear'
  );
  log('empty login submission shows validation');

  await page.fill('#login', user.email);
  await page.fill('#password', 'Wrong-password-1!');
  await page.click('button[type="submit"]');
  await page.getByText('Invalid email or password.').waitFor({ timeout: 10000 });
  log('invalid password shows inline error');

  await page.fill('#password', user.password);
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/home$/, { timeout: 20000 });
  const workspaceId = new URL(page.url()).pathname.split('/')[1];
  assert.equal(workspaceId, ids.workspaceId, 'login redirected to the wrong workspace');
  pass('browser login and bootstrap redirect');

  await page.reload({ waitUntil: 'networkidle' });
  assert(!page.url().includes('/login'), 'session did not persist after reload');
  pass('session persisted after reload');

  await page.goto(`${BASE_URL}/${workspaceId}/home`, { waitUntil: 'networkidle' });
  await page.getByText(/Good evening/i).first().waitFor({ timeout: 10000 });
  pass('home rendered with live profile');

  const placeholders = [
    ['dashboards', 'Page Dashborads in progress'],
    ['docs', 'Page Docs in progress'],
    ['goals', 'Page Goals in progress'],
    ['inbox', 'Page Inbox in progress'],
    ['pulse', 'Page Pulse in progress'],
    ['timesheets', 'Page Timesheets in progress'],
    ['whiteboards', 'Page Whiteboards in progress'],
  ];
  for (const [route, text] of placeholders) {
    await page.goto(`${BASE_URL}/${workspaceId}/${route}`, { waitUntil: 'domcontentloaded' });
    await page.getByText(text, { exact: true }).waitFor({ timeout: 10000 });
  }
  log('all original placeholder pages rendered');

  await page.goto(`${BASE_URL}/${workspaceId}/home`, { waitUntil: 'networkidle' });
  await page.evaluate(
    ({ spaceId, listId }) => {
      localStorage.setItem('spaceId', spaceId);
      localStorage.setItem('listId', listId);
      localStorage.setItem('visibleGroups', JSON.stringify(['To do', 'In Progress']));
    },
    { spaceId: ids.spaceId, listId: ids.listId }
  );
  await page.goto(`${BASE_URL}/${workspaceId}/l/${ids.listId}`, { waitUntil: 'networkidle' });
  await page.getByText('Everything', { exact: true }).first().waitFor({ timeout: 10000 });
  pass('list route rendered with bootstrap space/list IDs');

  const taskName = `Browser E2E ${Date.now()}`;
  const listArea = page.locator('div.flex.flex-col.gap-4.p-5');
  await listArea.getByText('Add Task', { exact: true }).first().click();
  await page.locator('#taskName').waitFor({ state: 'visible', timeout: 10000 });
  await page.fill('#taskName', taskName);
  await page.getByText('Save', { exact: true }).click();
  const createdTask = await waitForTask(ids.listId, user.token, taskName);
  pass('browser UI created a task with real workspace/list IDs');

  const row = page.locator('tr', { hasText: taskName }).first();
  await row.locator('td').first().click();
  await page.getByText('In Progress', { exact: true }).click();
  const updatedTask = await waitForTask(
    ids.listId,
    user.token,
    taskName,
    (task) => task.status === 'in_progress'
  );
  assert.equal(updatedTask.id, createdTask.id, 'the wrong task was updated');
  pass('browser UI updated task status through Supabase RLS');

  await page
    .locator('tr', { hasText: taskName })
    .first()
    .getByText(taskName, { exact: true })
    .click();
  await page.waitForURL(new RegExp(`/t/${createdTask.id}$`), { timeout: 10000 });
  assert.equal(await page.locator('input.text-3xl').inputValue(), taskName);
  pass('task detail route opened from the list with a real task ID');

  await page.goto(`${BASE_URL}/${workspaceId}/setting/profile`, { waitUntil: 'networkidle' });
  await page.getByText('My Settings', { exact: true }).last().waitFor({ timeout: 10000 });
  await page.goto(`${BASE_URL}/${workspaceId}/setting/users`, { waitUntil: 'networkidle' });
  await page.getByText('Manage people', { exact: true }).waitFor({ timeout: 10000 });
  pass('profile and user-management screens rendered');

  diagnostics.phase = 'post-logout';
  await page.goto(`${BASE_URL}/${workspaceId}/setting/profile`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await page.waitForURL(/\/login$/, { timeout: 10000 });
  pass('logout returned to login');

  const signedOut = await browser.newContext({ viewport: VIEWPORTS[1] });
  const signedOutPage = await signedOut.newPage();
  await signedOutPage.goto(`${BASE_URL}/${workspaceId}/home`, { waitUntil: 'domcontentloaded' });
  await signedOutPage.waitForURL(/\/login\?next=/, { timeout: 10000 });
  pass('signed-out protected route redirected to login');
  await signedOut.close();

  assertNoErrors(diagnostics, 'core flow');
  await context.close();
}

async function cleanup() {
  if (!client || createdUserIds.length === 0) {
    if (client) await client.end().catch(() => {});
    return;
  }
  try {
    await client.query('delete from public.tasks where creator_id = any($1::uuid[])', [
      createdUserIds,
    ]);
    await client.query('delete from public.workspaces where created_by = any($1::uuid[])', [
      createdUserIds,
    ]);
    await client.query('delete from auth.users where id = any($1::uuid[])', [createdUserIds]);
    log('temporary E2E users, workspaces, and tasks removed');
  } catch (_) {
    console.warn('WARN temporary E2E cleanup failed');
  }
  try {
    await client.end();
  } catch (_) {}
}

(async () => {
  fs.mkdirSync(OUTPUT, { recursive: true });
  let browser = null;
  try {
    loadEnvironment();
    client = await connectFromEnvironment();
    assert(client, 'unable to connect to hosted Postgres');
    const user = await createConfirmedUser();
    const bootstrapResult = await bootstrap(user.token);
    const ids = {
      workspaceId: String(bootstrapResult.active_workspace.id),
      spaceId: String(bootstrapResult.space?.id ?? bootstrapResult.active_workspace?.space?.id ?? ''),
      listId: String(bootstrapResult.list?.id ?? ''),
    };
    assert(ids.spaceId && ids.listId, 'bootstrap did not return a space and list');

    browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });

    const loginSelectors = {
      heading: 'h1',
      fields: { email: '#login', password: '#password' },
      submit: 'button[type="submit"]',
    };
    const signupSelectors = {
      heading: 'h1',
      fields: {
        fullName: '#fullName',
        email: '#login-email',
        password: '#login-password',
      },
      submit: 'button[type="submit"]',
    };
    for (const viewport of VIEWPORTS) {
      await checkAuthLayout(browser, '/login', loginSelectors, viewport);
      await checkAuthLayout(browser, '/signup', signupSelectors, viewport);
    }
    pass('login/signup visible at 1920x1080, 1366x768, 768x1024, and 390x844');

    await checkPublicRoutes(browser);
    await checkSignupForm(browser);
    await runAuthAndCoreFlow(browser, user, ids);
    console.log('All browser E2E checks passed.');
  } catch (error) {
    console.error(`E2E failed: ${error && error.message ? error.message : 'unknown error'}`);
    if (browser) {
      try {
        const context = await browser.newContext({ viewport: VIEWPORTS[1] });
        const page = await context.newPage();
        await context.tracing.start({ screenshots: true, snapshots: true });
        await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
        await context.tracing.stop({ path: path.join(OUTPUT, 'failure-trace.zip') });
        await page.screenshot({ path: path.join(OUTPUT, 'failure.png') });
        await context.close();
      } catch (_) {}
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    await cleanup();
  }
})();
