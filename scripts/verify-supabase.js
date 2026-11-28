'use strict';

// Live verification for the hosted Supabase backend.
// Creates temporary users, exercises Auth/PostgREST, checks RLS boundaries,
// then deletes every test user (public rows cascade). No secrets are printed.

const { loadEnvironment, connectFromEnvironment } = require('./db');

const createdUserIds = [];
let client = null;
let url = '';
let apiKey = '';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertDenied(response, message) {
  const noRows = Array.isArray(response.data) && response.data.length === 0;
  assert(response.status >= 400 || response.status === 204 || noRows, message);
}

function info(message) {
  console.log(`  ${message}`);
}

function pass(message) {
  console.log(`PASS ${message}`);
}

function warn(message) {
  console.log(`WARN ${message}`);
}

async function request(path, options = {}) {
  const headers = {
    apikey: apiKey,
    ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.prefer ? { Prefer: options.prefer } : {}),
    ...(options.headers ?? {}),
  };

  const response = await fetch(`${url}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: options.redirect ?? 'follow',
    signal: AbortSignal.timeout(20000),
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = { raw: '[non-JSON response]' };
    }
  }
  return { status: response.status, headers: response.headers, data };
}

function rpcResult(response) {
  return Array.isArray(response.data) ? response.data[0] : response.data;
}

async function createTestUser(label, suffix) {
  const email = `${label}_${suffix}@example.invalid`;
  const password = `Verify-${suffix}-Aa1!`;

  const signup = await request('/auth/v1/signup', {
    method: 'POST',
    body: { email, password, data: { full_name: `${label} Verifier` } },
  });
  assert(
    signup.status === 200 && signup.data?.user?.id,
    'email/password signup did not return a user'
  );

  const user = signup.data.user;
  createdUserIds.push(user.id);

  let accessToken = signup.data.access_token;
  let refreshToken = signup.data.refresh_token;

  // With dashboard email confirmation enabled, signup has no session. Confirm
  // the throwaway user in the database, then sign in normally via Auth REST.
  if (!accessToken) {
    await client.query(
      `update auth.users
          set email_confirmed_at = coalesce(email_confirmed_at, now()),
              confirmed_at = coalesce(confirmed_at, now()),
              confirmation_token = ''
        where id = $1`,
      [user.id]
    );
    const signIn = await request('/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: { email, password },
    });
    assert(
      signIn.status === 200 && signIn.data?.access_token,
      'email/password sign-in did not return a session'
    );
    accessToken = signIn.data.access_token;
    refreshToken = signIn.data.refresh_token;
  }

  assert(
    signup.data.user.email_confirmed_at || signup.data.access_token,
    'test user was not confirmed'
  );

  return { id: user.id, email, password, accessToken, refreshToken };
}

async function bootstrap(token, label) {
  const response = await request('/rest/v1/rpc/bootstrap_current_user', {
    method: 'POST',
    token,
    body: {},
  });
  assert(
    response.status === 200 && response.data && !response.data?.message,
    `${label} bootstrap failed`
  );
  return rpcResult(response);
}

async function ownershipCounts(userId) {
  const result = await client.query(
    `select
       (select count(*) from public.profiles where id = $1)::int as profiles,
       (select count(*) from public.workspaces where created_by = $1)::int as workspaces,
       (select count(*) from public.workspace_members where user_id = $1)::int as memberships,
       (select count(*) from public.spaces s
          join public.workspace_members wm on wm.workspace_id = s.workspace_id
         where wm.user_id = $1)::int as spaces,
       (select count(*) from public.lists l
          join public.spaces s on s.id = l.space_id
          join public.workspace_members wm on wm.workspace_id = s.workspace_id
         where wm.user_id = $1)::int as lists`,
    [userId]
  );
  const counts = result.rows[0];
  return `${counts.profiles}/${counts.workspaces}/${counts.memberships}/${counts.spaces}/${counts.lists}`;
}

async function verifyGoogleOAuth() {
  // A browser/Google account is required to finish the provider flow. We can
  // verify that Supabase accepts our redirect and starts the Google handshake.
  const response = await request(
    `/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(
      `${url}/auth/callback`
    )}`,
    { redirect: 'manual' }
  );
  const location = response.headers.get('location') ?? '';
  if (response.status < 300 || response.status > 399 || !location.includes('accounts.google.com')) {
    warn('Google OAuth did not start a redirect to Google; check that the provider is enabled.');
    return;
  }
  pass('Google OAuth authorization redirects to Google (browser completion not automated)');
}

async function run() {
  loadEnvironment();
  url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  apiKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? '';
  assert(url && apiKey, 'Supabase public environment variables are required.');

  client = await connectFromEnvironment();
  assert(client, 'Unable to connect to the database with verified TLS.');

  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const userA = await createTestUser('verify_a', suffix);
  const userB = await createTestUser('verify_b', suffix);

  const refreshed = await request('/auth/v1/token?grant_type=refresh_token', {
    method: 'POST',
    body: { refresh_token: userA.refreshToken },
  });
  assert(refreshed.status === 200 && refreshed.data?.access_token, 'session refresh failed');
  pass('live email/password signup, sign-in, email confirmation state, and session refresh');

  const firstBootstrap = await bootstrap(userA.accessToken, 'first bootstrap');
  const countsBefore = await ownershipCounts(userA.id);
  const secondBootstrap = await bootstrap(userA.accessToken, 'second bootstrap');
  const countsAfter = await ownershipCounts(userA.id);
  assert(countsBefore === countsAfter, 'repeated bootstrap created duplicate rows');
  assert(
    firstBootstrap.active_workspace?.id === secondBootstrap.active_workspace?.id,
    'repeated bootstrap changed the active workspace'
  );
  pass(`idempotent bootstrap (profile/workspace/membership/space/list counts ${countsAfter})`);

  const activeWorkspaceId = String(firstBootstrap.active_workspace?.id ?? '');
  const listId = String(firstBootstrap.list?.id ?? '');
  assert(activeWorkspaceId && listId, 'bootstrap did not return a workspace and list');

  const profileUpdate = await request(`/rest/v1/profiles?id=eq.${userA.id}`, {
    method: 'PATCH',
    token: userA.accessToken,
    prefer: 'return=representation',
    body: { full_name: 'Verified User' },
  });
  assert(profileUpdate.status === 200, 'profile update was denied for its owner');
  pass('owner profile update allowed by RLS');

  const taskCreate = await request('/rest/v1/tasks', {
    method: 'POST',
    token: userA.accessToken,
    prefer: 'return=representation',
    body: {
      list_id: listId,
      creator_id: userA.id,
      task_name: 'Verification task',
      details: 'Created by the live verification script',
      status: 'todo',
      priority: 'normal',
      time_estimate_minutes: 90,
    },
  });
  assert(
    taskCreate.status === 201 && taskCreate.data?.[0]?.id,
    'task insert was denied for a workspace member'
  );
  const taskId = String(taskCreate.data[0].id);

  const taskRead = await request(
    `/rest/v1/tasks?id=eq.${taskId}&select=task_name,status,time_estimate_minutes`,
    { token: userA.accessToken }
  );
  assert(
    taskRead.status === 200 && taskRead.data?.[0]?.task_name === 'Verification task',
    'owner could not read the newly created task'
  );

  const taskUpdate = await request(`/rest/v1/tasks?id=eq.${taskId}`, {
    method: 'PATCH',
    token: userA.accessToken,
    prefer: 'return=representation',
    body: { status: 'in_progress', details: 'Updated by the live verification script' },
  });
  assert(
    taskUpdate.status === 200 && taskUpdate.data?.[0]?.status === 'in_progress',
    'owner could not update the task'
  );

  const subtaskCreate = await request('/rest/v1/subtasks', {
    method: 'POST',
    token: userA.accessToken,
    prefer: 'return=representation',
    body: {
      task_id: taskId,
      name: 'Verification subtask',
      status: 'todo',
      priority: 'low',
      time_estimate_minutes: 15,
    },
  });
  assert(
    subtaskCreate.status === 201 && subtaskCreate.data?.[0]?.id,
    'subtask insert was denied for a workspace member'
  );
  const subtaskId = String(subtaskCreate.data[0].id);
  pass('core CRUD: owner task/subtask create, read, and update');

  const persisted = await client.query(
    `select t.status, t.details, t.time_estimate_minutes,
            (select count(*) from public.subtasks where id = $2)::int as subtask_count
       from public.tasks t where t.id = $1`,
    [taskId, subtaskId]
  );
  assert(
    persisted.rows[0]?.status === 'in_progress' && persisted.rows[0]?.subtask_count === 1,
    'CRUD changes were not persisted in Postgres'
  );
  pass('data persisted in hosted Postgres');

  const otherBootstrap = await bootstrap(userB.accessToken, 'other user bootstrap');
  const otherWorkspaceId = String(otherBootstrap.active_workspace?.id ?? '');
  assert(otherWorkspaceId !== activeWorkspaceId, 'test users unexpectedly shared a workspace');

  const otherTaskRead = await request(`/rest/v1/tasks?id=eq.${taskId}`, {
    token: userB.accessToken,
  });
  assert(
    otherTaskRead.status === 200 && Array.isArray(otherTaskRead.data) && otherTaskRead.data.length === 0,
    'another user could read a task outside their workspace'
  );

  const otherProfileRead = await request(`/rest/v1/profiles?id=eq.${userA.id}`, {
    token: userB.accessToken,
  });
  assert(
    otherProfileRead.status === 200 &&
      Array.isArray(otherProfileRead.data) &&
      otherProfileRead.data.length === 0,
    'another user could read a profile directly'
  );

  const foreignProfiles = await request('/rest/v1/rpc/list_workspace_profiles', {
    method: 'POST',
    token: userB.accessToken,
    body: { p_workspace_id: activeWorkspaceId },
  });
  assertDenied(foreignProfiles, 'another user could list profiles from a foreign workspace');

  const selfAddAdmin = await request('/rest/v1/workspace_members', {
    method: 'POST',
    token: userB.accessToken,
    prefer: 'return=representation',
    body: { workspace_id: activeWorkspaceId, user_id: userB.id, role: 'ADMIN' },
  });
  assertDenied(selfAddAdmin, 'another user could add themselves as ADMIN');

  const selfJoin = await request('/rest/v1/workspace_members', {
    method: 'POST',
    token: userB.accessToken,
    prefer: 'return=representation',
    body: { workspace_id: activeWorkspaceId, user_id: userB.id, role: 'MEMBER' },
  });
  assertDenied(selfJoin, 'another user could join a workspace without an invitation');

  await request(`/rest/v1/tasks?id=eq.${taskId}`, {
    method: 'PATCH',
    token: userB.accessToken,
    body: { status: 'completed', details: 'unauthorized update' },
  });
  await request(`/rest/v1/tasks?id=eq.${taskId}`, {
    method: 'DELETE',
    token: userB.accessToken,
  });
  const intrusiveInsert = await request('/rest/v1/tasks', {
    method: 'POST',
    token: userB.accessToken,
    prefer: 'return=representation',
    body: {
      list_id: listId,
      creator_id: userB.id,
      task_name: 'Unauthorized task',
      status: 'todo',
    },
  });
  assert(intrusiveInsert.status >= 400, 'another user could insert into a foreign workspace');

  const unchanged = await client.query(
    `select t.status, t.details,
            (select count(*) from public.tasks where task_name = 'Unauthorized task')::int as unauthorized_count
       from public.tasks t where t.id = $1`,
    [taskId]
  );
  assert(
    unchanged.rows[0]?.status === 'in_progress' &&
      unchanged.rows[0]?.details === 'Updated by the live verification script' &&
      unchanged.rows[0]?.unauthorized_count === 0,
    'cross-user RLS denial did not hold'
  );

  const anonRead = await request(`/rest/v1/tasks?id=eq.${taskId}`);
  assert(
    anonRead.status >= 400 ||
      (Array.isArray(anonRead.data) && anonRead.data.length === 0),
    'anonymous client could read task data'
  );

  const anonInsert = await request('/rest/v1/tasks', {
    method: 'POST',
    prefer: 'return=representation',
    body: {
      list_id: listId,
      creator_id: userA.id,
      task_name: 'Anonymous task',
      status: 'todo',
    },
  });
  assertDenied(anonInsert, 'anonymous client could insert task data');

  const anonDeleteAccount = await request('/rest/v1/rpc/delete_current_user', {
    method: 'POST',
    body: {},
  });
  assertDenied(anonDeleteAccount, 'anonymous client could call self-service account deletion');
  pass('cross-user and anonymous RLS allow/deny behavior');

  const addMember = await request('/rest/v1/workspace_members', {
    method: 'POST',
    token: userA.accessToken,
    prefer: 'return=representation',
    body: { workspace_id: activeWorkspaceId, user_id: userB.id, role: 'MEMBER' },
  });
  assert(
    addMember.status === 201 && addMember.data?.[0]?.id,
    'workspace ADMIN could not add a member'
  );
  const bMembershipId = String(addMember.data[0].id);
  const aMembership = await client.query(
    'select id from public.workspace_members where workspace_id = $1 and user_id = $2',
    [activeWorkspaceId, userA.id]
  );
  const aMembershipId = String(aMembership.rows[0]?.id ?? '');
  assert(aMembershipId, 'bootstrap did not create an ADMIN membership');

  const memberPromote = await request(`/rest/v1/workspace_members?id=eq.${bMembershipId}`, {
    method: 'PATCH',
    token: userB.accessToken,
    prefer: 'return=representation',
    body: { role: 'ADMIN' },
  });
  assertDenied(memberPromote, 'a non-admin member could promote themselves to ADMIN');

  const memberDeleteOther = await request(`/rest/v1/workspace_members?id=eq.${aMembershipId}`, {
    method: 'DELETE',
    token: userB.accessToken,
    prefer: 'return=representation',
  });
  assertDenied(memberDeleteOther, 'a non-admin member could remove another membership');

  const memberDeleteWorkspace = await request(`/rest/v1/workspaces?id=eq.${activeWorkspaceId}`, {
    method: 'DELETE',
    token: userB.accessToken,
    prefer: 'return=representation',
  });
  assertDenied(memberDeleteWorkspace, 'a non-admin member could delete the workspace');

  const lastAdminDelete = await request(`/rest/v1/workspace_members?id=eq.${aMembershipId}`, {
    method: 'DELETE',
    token: userA.accessToken,
    prefer: 'return=representation',
  });
  assert(
    lastAdminDelete.status >= 400,
    'the last ADMIN membership could be removed directly'
  );
  pass('member management restricted to ADMIN; last-ADMIN guard retained');

  const subtaskDelete = await request(`/rest/v1/subtasks?id=eq.${subtaskId}`, {
    method: 'DELETE',
    token: userA.accessToken,
  });
  const taskDelete = await request(`/rest/v1/tasks?id=eq.${taskId}`, {
    method: 'DELETE',
    token: userA.accessToken,
  });
  const remaining = await client.query(
    'select (select count(*) from public.tasks where id = $1)::int as tasks, (select count(*) from public.subtasks where id = $2)::int as subtasks',
    [taskId, subtaskId]
  );
  assert(
    subtaskDelete.status < 400 &&
      taskDelete.status < 400 &&
      remaining.rows[0]?.tasks === 0 &&
      remaining.rows[0]?.subtasks === 0,
    'owner delete was denied or records were not removed'
  );
  pass('core CRUD: delete and persistence');

  await verifyGoogleOAuth();

  const logout = await request('/auth/v1/logout', {
    method: 'POST',
    token: userA.accessToken,
    body: {},
  });
  assert(logout.status < 400, 'logout failed');
  pass('logout endpoint');

  const userC = await createTestUser('verify_c', suffix);
  const userCBootstrap = await bootstrap(userC.accessToken, 'self-delete user bootstrap');
  assert(userCBootstrap.active_workspace?.id, 'self-delete user bootstrap had no workspace');
  const selfDelete = await request('/rest/v1/rpc/delete_current_user', {
    method: 'POST',
    token: userC.accessToken,
    body: {},
  });
  assert(
    selfDelete.status === 200 && selfDelete.data === true,
    'self-service account deletion failed'
  );
  const selfDeleteState = await client.query(
    `select
       (select count(*) from auth.users where id = $1)::int as deleted_user,
       (select count(*) from public.profiles where id = $1)::int as deleted_profile,
       (select count(*) from public.workspaces where created_by = $1)::int as orphan_workspaces,
       (select count(*) from auth.users where id = $2)::int as other_user`,
    [userC.id, userA.id]
  );
  assert(
    selfDeleteState.rows[0].deleted_user === 0 &&
      selfDeleteState.rows[0].deleted_profile === 0 &&
      selfDeleteState.rows[0].orphan_workspaces === 0 &&
      selfDeleteState.rows[0].other_user === 1,
    'self-service deletion removed the wrong records'
  );
  const deletedIndex = createdUserIds.indexOf(userC.id);
  if (deletedIndex >= 0) createdUserIds.splice(deletedIndex, 1);
  pass('self-service account deletion removes only the caller and their sole-member workspace');
}

async function cleanup() {
  if (!client || createdUserIds.length === 0) return;

  // Remove test-owned workspaces first so membership cascade cleanup does not
  // trip the "last ADMIN" guard for a workspace that still exists.
  try {
    await client.query('delete from public.workspaces where created_by = any($1::uuid[])', [
      createdUserIds,
    ]);
  } catch (_) {
    warn('temporary workspace cleanup failed');
  }

  for (const userId of createdUserIds) {
    try {
      await client.query('delete from auth.users where id = $1', [userId]);
    } catch (_) {
      warn('temporary test user cleanup failed');
    }
  }
  try {
    await client.end();
  } catch (_) {
    // Already disconnected.
  }
}

(async () => {
  try {
    await run();
    console.log('All live Supabase checks passed.');
  } catch (error) {
    console.error(`Verification failed: ${error && error.message ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
})();
