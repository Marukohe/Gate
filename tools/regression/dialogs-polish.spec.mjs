import { once } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import { expect } from 'playwright/test';
import { gateAuth } from '../../server/dist/auth.js';
import { test } from './gate.mjs';

// Prevent the production PWA service worker from bypassing Playwright route stubs in WebKit.
test.use({ serviceWorkers: 'block' });

function failOnNativeDialog(page) {
  const seen = [];
  page.on('dialog', (dialog) => {
    seen.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
  return seen;
}

const fitsHorizontally = (locator) => locator.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);

async function interceptMonitor(page, transform) {
  await page.route(/\/api\/monitor(\?.*)?$/, async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const body = await response.json();
    const headers = { ...response.headers() };
    delete headers.etag;
    await route.fulfill({ status: response.status(), headers, json: transform(body) });
  });
}

test('ConfirmDialog stacks cleanly, guards double-click and slow errors, and blocks stale Stop task without native dialogs', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  const store = gate.teamStore;
  const serverId = gate.serverUrl.split('/').at(-1);
  await gate.open(page);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers: { Origin: gate.origin },
    data: {
      name: 'Long-named Release Verification Team for Confirm Testing',
      goal: 'Verify confirm dialogs',
      members: [
        { handle: 'Lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
        { handle: 'Dev', role: 'developer', duty: 'Build', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();
  const task = store.createTask(id, 'Check confirm guard', 1);
  await page.reload();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Long-named Release/ }).click();
  await page.getByRole('textbox', { name: 'Message the team' }).waitFor();

  // Open task strip and open Stop task confirm dialog.
  await page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: /^Tasks/ }).click();
  await page.getByRole('complementary', { name: 'Tasks' }).getByRole('button', { name: /Check confirm guard/ }).click();
  const strip = page.locator('.task-strip');
  const stopTrigger = strip.getByRole('button', { name: 'Stop task', exact: true });
  await stopTrigger.click();

  const stopDialog = page.getByRole('dialog', { name: `Stop #${task.number}?` });
  await expect(stopDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();

  // Double-click during slow request sends only one POST, locks Escape, and shows error in place on failure.
  let stopCalls = 0;
  let releaseStop;
  const stopHeld = new Promise((resolve) => { releaseStop = resolve; });
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'POST' && req.path === `/teams/${id}/tasks/${task.id}/stop`) {
      stopCalls++;
      await stopHeld;
      return res.status(500).json({ error: 'Runner did not respond in time.' });
    }
    next();
  };

  await stopDialog.getByRole('button', { name: 'Stop task', exact: true }).evaluate((btn) => { btn.click(); btn.click(); });
  await expect(stopDialog.getByRole('button', { name: 'Stopping…', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(stopDialog).toBeVisible();
  releaseStop();
  await expect(stopDialog.getByRole('alert')).toHaveText('Runner did not respond in time.');
  expect(stopCalls).toBe(1);

  // Stale-state guard: task finishes while confirm dialog is open -> confirm disables with explanation.
  gate.native.beforeApi = undefined;
  store.updateTask(task.id, { phase: 'done', finishedAt: Date.now() });
  for (const socket of gate.sockets.clients) socket.send(JSON.stringify({ type: 'team', teamId: id }));
  await expect(stopDialog.getByRole('alert')).toHaveText(`#${task.number} has already finished.`);
  await expect(stopDialog.getByRole('button', { name: 'Stop task', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(stopDialog).toHaveCount(0);

  // Stacked ConfirmDialog over ServerDialog: Escape closes only ConfirmDialog and keeps ServerDialog open.
  await page.getByRole('button', { name: /^Manage Development/ }).click();
  await page.getByRole('menuitem', { name: 'Edit Development' }).click();
  const serverDialog = page.getByRole('dialog', { name: 'Edit server' });
  await expect(serverDialog).toBeVisible();
  const removeBtn = serverDialog.getByRole('button', { name: /^Remove / });
  await removeBtn.click();
  const removeConfirm = page.getByRole('dialog', { name: 'Remove Development?' });
  await expect(removeConfirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(removeConfirm).toHaveCount(0);
  await expect(serverDialog).toBeVisible();
  await expect(removeBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(serverDialog).toHaveCount(0);

  expect(nativeDialogs).toEqual([]);
});

test('ServerDialog preserves saved password and auto-expands collapsed Tool paths on error', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  await gate.open(page);

  // 1. Add a password-authenticated server via API and expose it in monitor so Edit server can open it.
  const created = await page.request.post(gate.origin + '/api/servers', {
    data: {
      name: 'Password Server',
      host: 'pw.example.test',
      port: 22,
      username: 'alex',
      authType: 'password',
      password: 'super-secret-password',
      tool: 'codex',
      executablePath: 'codex',
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const pwServer = await created.json();
  expect(pwServer.hasPassword).toBe(true);

  let sentPutBody;
  let currentName = pwServer.name;
  gate.native.beforeApi = (req, _res, next) => {
    if (req.method === 'PUT' && req.path === `/servers/${pwServer.id}`) {
      sentPutBody = req.body;
      currentName = req.body.name;
    }
    next();
  };
  await interceptMonitor(page, (body) => ({
    ...body,
    servers: [...body.servers, { ...pwServer, name: currentName, toolName: 'Codex', state: 'connected', sessions: [], hasMore: false }],
  }));

  await page.reload();
  await expect(page.getByRole('button', { name: /^Manage Password Server/ })).toBeVisible();
  await page.getByRole('button', { name: /^Manage Password Server/ }).click();
  await page.getByRole('menuitem', { name: 'Edit Password Server' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit server' });
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Password Server');
  await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue('');

  // Leaving password blank keeps saved password intact and omits empty password from payload.
  await dialog.getByLabel('Name', { exact: true }).fill('Password Server Renamed');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(sentPutBody.password).toBeUndefined();
  const serversAfter = await (await page.request.get(gate.origin + '/api/servers')).json();
  const saved = serversAfter.find((entry) => entry.id === pwServer.id);
  expect(saved?.name).toBe('Password Server Renamed');
  expect(saved?.hasPassword).toBe(true);

  // 2. On the SSH account (Development), enter a relative tool path, collapse Tool paths, and save ->
  // server validation rejects it and ServerDialog auto-expands Tool paths with error above buttons.
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'PUT' && req.path.startsWith('/ssh/accounts/') && req.body?.executables?.codex === 'relative/codex') {
      return res.status(400).json({ error: 'Use an absolute path for Codex.' });
    }
    next();
  };
  await page.getByRole('button', { name: /^Manage Development/ }).click();
  await page.getByRole('menuitem', { name: 'Edit Development' }).click();
  await expect(dialog).toBeVisible();
  const toolPaths = dialog.locator('details[data-fold="tool-paths"]');
  await toolPaths.locator('summary').click();
  await expect(toolPaths).toHaveAttribute('open', '');
  await toolPaths.getByLabel('Codex', { exact: true }).fill('relative/codex');
  await toolPaths.locator('summary').click();
  await expect(toolPaths).not.toHaveAttribute('open', '');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Use an absolute path for Codex.');
  await expect(toolPaths).toHaveAttribute('open', '');
  expect(await fitsHorizontally(dialog)).toBe(true);
  await page.keyboard.press('Escape');

  expect(nativeDialogs).toEqual([]);
});

test('SessionFilters restores archived sessions immediately while folder edits wait for Save', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  await gate.open(page);
  const archived = await page.request.post(gate.serverUrl + '/sessions/archived-1/archive', {
    data: { name: 'Archived work', cwd: '/repo/deep/long/path/that/should/truncate/cleanly' },
  });
  expect(archived.ok(), await archived.text()).toBe(true);

  await page.getByRole('button', { name: /^Manage Development/ }).click();
  await page.getByRole('menuitem', { name: 'Filter sessions on Development' }).click();
  const dialog = page.getByRole('dialog', { name: 'Session filters' });
  await expect(dialog).toBeVisible();

  // Hide a directory, then restore an archived session, then Cancel:
  // Restore must already be saved, while the hidden folder must NOT be saved.
  await dialog.getByRole('button', { name: 'Hide /repo', exact: true }).click();
  await dialog.getByText(/^Archived sessions\s+1$/).click();
  await dialog.getByRole('button', { name: 'Restore Archived work', exact: true }).click();
  await expect(dialog.getByText('No archived sessions.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const afterCancel = await (await page.request.get(gate.serverUrl + '/visibility')).json();
  expect(afterCancel.archivedSessions).toEqual([]);
  expect(afterCancel.excludedDirectories).toEqual([]);

  // Now hide a directory and click Save -> persisted.
  await page.getByRole('button', { name: /^Manage Development/ }).click();
  await page.getByRole('menuitem', { name: 'Filter sessions on Development' }).click();
  await dialog.getByRole('button', { name: 'Hide /repo', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const afterSave = await (await page.request.get(gate.serverUrl + '/visibility')).json();
  expect(afterSave.excludedDirectories).toEqual(['/repo']);

  expect(nativeDialogs).toEqual([]);
});

test('inline errors replace all three native alerts (pins, sign out, edit server)', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  await gate.open(page);

  // 1. Failed pin save shows inline error inside Pin sessions dialog and sidebar, surviving background refresh.
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'PUT' && req.path === '/preferences/pins') {
      return res.status(500).json({ error: 'Pin storage unavailable.' });
    }
    next();
  };
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Choose pinned sessions…' }).click();
  const pinDialog = page.getByRole('dialog', { name: 'Pin sessions' });
  const pinCheckbox = pinDialog.getByRole('checkbox', { name: /^Review/ });
  await pinCheckbox.click();
  await expect(pinCheckbox).not.toBeChecked();
  await expect(pinDialog.getByRole('alert')).toContainText('Pin storage unavailable.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Pinned sessions' }).getByRole('alert')).toContainText('Pin storage unavailable.');
  await page.getByRole('button', { name: 'Dismiss pin error', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Pinned sessions' }).getByRole('alert')).toHaveCount(0);

  // 2. Failed Sign out shows inline error inside Settings popover.
  await page.route(/\/api\/auth$/, async (route) => {
    if (route.request().method() === 'DELETE') {
      return route.fulfill({ status: 500, json: { error: 'Auth service unreachable.' } });
    }
    await route.continue();
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(settings.getByRole('alert')).toHaveText('Auth service unreachable.');
  await page.keyboard.press('Escape');
  await page.unroute(/\/api\/auth$/);

  // 3. Failed Edit server shows inline dismissible error in the sidebar.
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'GET' && req.path === '/servers') {
      return res.status(503).json({ error: 'Could not read server list.' });
    }
    next();
  };
  await page.reload();
  await page.getByRole('button', { name: /^Manage Development/ }).click();
  await page.getByRole('menuitem', { name: 'Edit Development' }).click();
  await expect(page.getByRole('complementary', { name: 'Sessions' }).getByRole('alert').filter({ hasText: 'Could not read server list.' })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss error', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Sessions' }).getByRole('alert').filter({ hasText: 'Could not read server list.' })).toHaveCount(0);

  expect(nativeDialogs).toEqual([]);
});

test('GateUpdate updates only checked gateways, isolates row errors, and preserves reconnect progress', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  const peerState = {
    gw1: { version: '1.5.0', latestVersion: '1.6.0', phase: 'idle', restarting: false, calls: [] },
    gw2: { version: '1.5.0', latestVersion: '1.6.0', phase: 'idle', restarting: false, calls: [] },
    gw3: { version: '1.5.0', latestVersion: '1.6.0', phase: 'idle', restarting: false, calls: [] },
  };
  await interceptMonitor(page, (body) => ({
    ...body,
    gateways: [
      { id: 'gw1', name: 'Office Gate', url: 'http://127.0.0.1:9001', state: 'connected' },
      { id: 'gw2', name: 'Lab Gate', url: 'http://127.0.0.1:9002', state: 'connected' },
      { id: 'gw3', name: 'Unchecked Gate', url: 'http://127.0.0.1:9003', state: 'connected' },
    ],
  }));

  await page.route(/\/api\/update$/, (route) => route.fulfill({
    json: { version: '1.6.0', latestVersion: '1.6.0', phase: 'idle' },
  }));
  await page.route(/\/api\/gateways\/gw[123]\/update$/, async (route) => {
    const match = route.request().url().match(/\/api\/gateways\/(gw[123])\/update$/);
    if (!match) return route.continue();
    const peer = peerState[match[1]];
    if (route.request().method() === 'GET') {
      if (peer.restarting) return route.fulfill({ status: 503, json: { error: 'Restarting' } });
      return route.fulfill({ json: { version: peer.version, latestVersion: peer.latestVersion, phase: peer.phase } });
    }
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      peer.calls.push(body.action);
      if (match[1] === 'gw2' && body.action === 'install') {
        return route.fulfill({ status: 500, json: { error: 'Disk full on Lab Gate.' } });
      }
      if (body.action === 'install') peer.phase = 'installing';
      return route.fulfill({ status: 202, json: { accepted: true } });
    }
    return route.continue();
  });

  await gate.open(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Update Gate', exact: true }).last().click();
  const dialog = page.getByRole('dialog', { name: 'Update Gate' });
  const region = dialog.getByRole('region', { name: 'Gateway updates' });
  await expect(region.getByText('v1.6.0 available')).toHaveCount(3);

  // Select gw1 and gw2, leave gw3 unchecked.
  await region.getByRole('checkbox', { name: 'Office Gate', exact: true }).check();
  await region.getByRole('checkbox', { name: 'Lab Gate', exact: true }).check();
  await region.getByRole('button', { name: 'Update 2 selected', exact: true }).click();

  // gw1 installs and survives reconnect; gw2 shows isolated error; gw3 gets zero install calls.
  await expect(region.getByText('Installing the new version…')).toBeVisible();
  await expect(region.getByRole('alert')).toHaveText('Disk full on Lab Gate.');
  expect(peerState.gw1.calls).toEqual(['install']);
  expect(peerState.gw2.calls).toEqual(['install']);
  expect(peerState.gw3.calls).toEqual([]);

  peerState.gw1.restarting = true;
  await expect(region.getByText('Waiting for Gate to reconnect…')).toBeVisible();
  peerState.gw1.restarting = false;
  peerState.gw1.version = '1.6.0';
  peerState.gw1.phase = 'idle';
  await expect(region.getByText('Up to date', { exact: true })).toBeVisible();
  expect(await fitsHorizontally(dialog)).toBe(true);
  await page.keyboard.press('Escape');

  expect(nativeDialogs).toEqual([]);
});

test('TodoDialog and RenameSessionDialog work cleanly on Frame', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'POST' && req.path.endsWith('/sessions/native/rename')) {
      const nextName = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim() : 'Review';
      gate.native.thread.name = nextName;
      return res.json({ renamed: true });
    }
    next();
  };
  await gate.open(page);

  // RenameSessionDialog: focuses Name input cleanly despite opening from Session details popover, saves cleanly.
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByRole('button', { name: 'Rename session', exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: 'Rename session' });
  await expect(renameDialog.getByLabel('Name', { exact: true })).toBeFocused();
  await renameDialog.getByLabel('Name', { exact: true }).fill('Custom display name');
  await renameDialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(renameDialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Custom display name' })).toBeVisible();

  // TodoDialog: status indicators, add and remove task cleanly.
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByRole('button', { name: 'Todo list', exact: true }).click();
  const todoDialog = page.getByRole('dialog', { name: 'Todo list' });
  await todoDialog.getByLabel('Task', { exact: true }).fill('Verify flat dialog styles');
  await todoDialog.getByRole('button', { name: 'Add task', exact: true }).click();
  const items = todoDialog.getByRole('list', { name: 'Tasks' }).getByRole('listitem');
  await expect(items).toHaveCount(1);
  await expect(items.first().getByRole('img', { name: 'Queued' })).toBeVisible();
  await items.first().getByRole('button', { name: /^Remove / }).click();
  await expect(todoDialog.getByRole('heading', { name: 'Nothing queued' })).toBeVisible();
  await page.keyboard.press('Escape');

  expect(nativeDialogs).toEqual([]);
});

test.describe('mobile 390px overflow and touch checks', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('polished dialogs and ConfirmDialog fit 390px with long names and zero overflow', async ({ page, gate }) => {
    const nativeDialogs = failOnNativeDialog(page);
    await gate.open(page);
    const created = await page.request.post(gate.origin + '/api/servers', {
      data: {
        name: 'Very-Long-Production-Build-Server-Name-Without-Spaces-To-Test-Wrapping',
        host: 'very-long-hostname-for-overflow-check.internal.example.com',
        port: 2222,
        username: 'deployment-operator',
        authType: 'password',
        password: 'pw',
        tool: 'codex',
        executablePath: 'codex',
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const longServer = await created.json();
    await interceptMonitor(page, (body) => ({
      ...body,
      servers: [...body.servers, { ...longServer, toolName: 'Codex', state: 'connected', sessions: [], hasMore: false }],
    }));
    await page.reload();
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).tap();

    // Open Edit server -> check fit -> open Remove ConfirmDialog -> check fit and 44px touch targets.
    await page.getByRole('button', { name: /^Manage Very-Long-Production/ }).tap();
    await page.getByRole('menuitem', { name: /^Edit Very-Long-Production/ }).tap();
    const serverDialog = page.getByRole('dialog', { name: 'Edit server' });
    await expect(serverDialog).toBeVisible();
    expect(await fitsHorizontally(serverDialog)).toBe(true);
    await serverDialog.getByRole('button', { name: 'Remove server', exact: true }).tap();
    const confirm = page.getByRole('dialog', { name: /^Remove Very-Long-Production/ });
    await expect(confirm).toBeVisible();
    expect(await fitsHorizontally(confirm)).toBe(true);
    for (const label of ['Cancel', 'Remove server']) {
      await expect.poll(async () => (await confirm.getByRole('button', { name: label, exact: true }).boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).tap();
    await expect(confirm).toHaveCount(0);
    await serverDialog.getByRole('button', { name: 'Cancel', exact: true }).tap();

    expect(nativeDialogs).toEqual([]);
  });

  test('GateUpdate keeps installing tool progress visible on 390px and gives This Gate Update a 44px touch hit target', async ({ page, gate }) => {
    const nativeDialogs = failOnNativeDialog(page);
    await page.route(/\/api\/update$/, (route) => route.fulfill({
      json: { version: '1.10.8', latestVersion: '1.11.0', phase: 'idle' },
    }));
    await interceptMonitor(page, (body) => ({
      ...body,
      servers: body.servers.map((entry) => entry.tool === 'ssh' ? {
        ...entry,
        name: 'Very-Long-Production-Studio-Build-Cluster-Server-Name-East-Region-01',
        installableTools: [{
          id: 'codex',
          name: 'Codex',
          state: 'installed',
          version: '0.42.0',
          latest: '0.43.1',
          signedIn: true,
          source: 'npm',
          job: { id: 'job-1', action: 'update', phase: 'installing', startedAt: Date.now() },
        }],
      } : entry),
    }));

    await gate.open(page);
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).tap();
    await page.getByRole('button', { name: 'Update Gate', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: 'Update Gate' });
    await expect(dialog).toBeVisible();
    expect(await fitsHorizontally(dialog)).toBe(true);

    // Tool installing progress must remain completely visible and untruncated on 390px.
    const toolStatus = dialog.getByRole('region', { name: 'AI tool updates' }).getByRole('status').filter({ hasText: 'Installing…' });
    await expect(toolStatus).toBeVisible();
    expect(await toolStatus.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth + 1 && rect.right <= window.innerWidth + 0.5;
    })).toBe(true);

    // This Gate Update button must have at least 44px actual hit height via elementFromPoint.
    const updateBtn = dialog.getByRole('region', { name: 'This Gate update' }).getByRole('button', { name: 'Update', exact: true });
    await expect(updateBtn).toBeVisible();
    await expect.poll(() => updateBtn.evaluate((btn) => {
      const rect = btn.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2);
      const start = Math.floor(rect.top) - 10;
      const end = Math.ceil(rect.bottom) + 10;
      let hitPixels = 0;
      for (let y = start; y <= end; y++) {
        const el = document.elementFromPoint(x, y);
        if (el === btn || btn.contains(el)) hitPixels++;
      }
      return hitPixels;
    })).toBeGreaterThanOrEqual(44);

    await page.keyboard.press('Escape');
    expect(nativeDialogs).toEqual([]);
  });
});

test('ConfirmDialog blocks stale member session rebind, blocks stale schedule edits, and keeps in-flight lock across title changes', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  const store = gate.teamStore;
  const serverId = gate.serverUrl.split('/').at(-1);
  await gate.open(page);

  // 1. Member New session confirm blocks if member is rebound to another session while dialog is open.
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers: { Origin: gate.origin },
    data: {
      name: 'Harbor',
      goal: 'Ship safely',
      members: [
        { handle: 'Lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
        { handle: 'Kai', role: 'developer', duty: 'Code', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();
  const kai = store.members(id).find((m) => m.handle === 'Kai');
  store.saveSession(kai.id, { serverId, cwd: '/repo', sessionId: 'session-old', told: {} });
  await page.reload();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Harbor/ }).click();
  await page.getByRole('textbox', { name: 'Message the team' }).waitFor();
  await page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Team settings', exact: true }).click();
  const form = page.getByRole('form', { name: 'Team settings' });
  await form.getByRole('tab', { name: /^Members/ }).click();
  await form.locator('.team-roster-row').filter({ hasText: 'Kai' }).click();
  const kaiGroup = page.getByRole('group', { name: 'Member Kai', exact: true });
  await kaiGroup.getByRole('button', { name: 'New session', exact: true }).click();
  const renewDialog = page.getByRole('dialog', { name: 'Start a new session for Kai?' });
  await expect(renewDialog).toBeVisible();

  // Rebind Kai to another session via real API and notify the browser.
  const rebind = await page.request.put(`${gate.origin}/api/teams/${id}/members/${kai.id}/session`, {
    headers: { Origin: gate.origin },
    data: { serverId, sessionId: 'native' },
  });
  expect(rebind.ok(), await rebind.text()).toBe(true);
  await expect(renewDialog.getByRole('alert')).toContainText('session changed');
  await expect(renewDialog.getByRole('button', { name: 'Start new session', exact: true })).toBeDisabled();
  expect(store.session(kai.id)?.sessionId).toBe('native');
  await renewDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(renewDialog).toHaveCount(0);

  // 2. In-flight Delete team lock must NOT unlock when team title changes mid-request.
  await form.getByRole('tab', { name: 'General', exact: true }).click();
  let deleteCalls = 0;
  let releaseDelete;
  const deleteHeld = new Promise((resolve) => { releaseDelete = resolve; });
  gate.native.beforeApi = async (req, _res, next) => {
    if (req.method === 'DELETE' && req.path === `/teams/${id}`) {
      deleteCalls++;
      await deleteHeld;
    }
    next();
  };
  await form.getByRole('button', { name: 'Delete team', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Delete Harbor?' });
  await deleteDialog.getByRole('button', { name: 'Delete team', exact: true }).click();
  await expect(deleteDialog.getByRole('button', { name: 'Deleting…', exact: true })).toBeDisabled();

  // Rename team through real API while DELETE is still in flight -> title updates, lock stays active!
  const renameTeam = await page.request.put(`${gate.origin}/api/teams/${id}`, {
    headers: { Origin: gate.origin },
    data: { name: 'Harbor Renamed' },
  });
  expect(renameTeam.ok(), await renameTeam.text()).toBe(true);
  const renamedDialog = page.getByRole('dialog', { name: 'Delete Harbor Renamed?' });
  await expect(renamedDialog).toBeVisible();
  await expect(renamedDialog.getByRole('button', { name: 'Deleting…', exact: true })).toBeDisabled();
  await renamedDialog.getByRole('button', { name: 'Deleting…', exact: true }).click({ force: true });
  expect(deleteCalls).toBe(1);
  releaseDelete();
  await expect(renamedDialog).toHaveCount(0);
  expect(deleteCalls).toBe(1);
  gate.native.beforeApi = undefined;

  // 3. Schedule Delete confirm blocks if the schedule is edited elsewhere while dialog is open.
  const schedRes = await page.request.post(gate.sessionUrl + '/schedules', {
    data: { cwd: '/repo', prompt: 'Original nightly check', timeZone: 'UTC', weekday: null, intervalSeconds: 3600 },
  });
  expect(schedRes.status(), await schedRes.text()).toBe(201);
  const sched = await schedRes.json();
  await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
  const schedList = page.getByRole('dialog', { name: 'Scheduled prompts' });
  await expect(schedList.getByText('Original nightly check')).toBeVisible();
  await schedList.getByRole('button', { name: 'More for Original nightly check' }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const schedConfirm = page.getByRole('dialog', { name: 'Delete this schedule?' });
  await expect(schedConfirm).toBeVisible();

  // Edit the schedule via real API and wait for list poll to refresh.
  const editSched = await page.request.put(`${gate.serverUrl}/schedules/${sched.id}`, {
    data: { cwd: '/repo', prompt: 'Updated critical deploy check', timeZone: 'UTC', weekday: null, intervalSeconds: 3600, enabled: true },
  });
  expect(editSched.ok(), await editSched.text()).toBe(true);
  await expect(schedConfirm.getByRole('alert')).toContainText('changed while this dialog was open');
  await expect(schedConfirm.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
  await schedConfirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(schedConfirm).toHaveCount(0);
  await expect(schedList.getByText('Updated critical deploy check')).toBeVisible();
  const remaining = await (await page.request.get(gate.origin + '/api/schedules')).json();
  expect(remaining.schedules.map((item) => item.prompt)).toEqual(['Updated critical deploy check']);

  expect(nativeDialogs).toEqual([]);
});

test('pre-submit fresh verification blocks stale deletes across two tabs without waiting for polling and blocks stale session resets when detail reads lag', async ({ page, other, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  const store = gate.teamStore;
  const serverId = gate.serverUrl.split('/').at(-1);

  // --- Part 1: Two-tab schedule edit vs immediate Delete (no poll wait) + verification failure ---
  await gate.open(page);
  await gate.open(other);
  const schedRes = await page.request.post(gate.sessionUrl + '/schedules', {
    data: { cwd: '/repo', prompt: 'Tab A original prompt', timeZone: 'UTC', weekday: null, intervalSeconds: 3600 },
  });
  expect(schedRes.status(), await schedRes.text()).toBe(201);

  // Tab A opens Delete confirm dialog.
  await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
  const listA = page.getByRole('dialog', { name: 'Scheduled prompts' });
  await expect(listA.getByText('Tab A original prompt')).toBeVisible();
  await listA.getByRole('button', { name: 'More for Tab A original prompt' }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirmA = page.getByRole('dialog', { name: 'Delete this schedule?' });
  await expect(confirmA).toBeVisible();

  // Tab B edits and saves the same schedule.
  await other.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
  const listB = other.getByRole('dialog', { name: 'Scheduled prompts' });
  await expect(listB.getByText('Tab A original prompt')).toBeVisible();
  await listB.getByRole('button', { name: 'More for Tab A original prompt' }).click();
  await other.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const editB = other.getByRole('dialog', { name: 'Edit schedule' });
  await editB.getByLabel('Prompt', { exact: true }).fill('Tab B updated prompt');
  await editB.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(listB.getByText('Tab B updated prompt')).toBeVisible();

  // Immediately confirm Delete in Tab A BEFORE Tab A's 5s poll ticks.
  let scheduleDeleteCalls = 0;
  let failScheduleRead = false;
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'DELETE' && req.path.includes('/schedules/')) scheduleDeleteCalls++;
    if (failScheduleRead && req.method === 'GET' && req.path === '/schedules') {
      return res.status(503).json({ error: 'Schedule store offline.' });
    }
    next();
  };
  await expect(confirmA.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
  await confirmA.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirmA.getByRole('alert')).toContainText('changed while this dialog was open');
  expect(scheduleDeleteCalls).toBe(0);
  await confirmA.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmA).toHaveCount(0);
  await expect(listA.getByText('Tab B updated prompt')).toBeVisible();

  // Verification read failure must also prevent DELETE.
  await listA.getByRole('button', { name: 'More for Tab B updated prompt' }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await expect(confirmA).toBeVisible();
  failScheduleRead = true;
  await confirmA.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirmA.getByRole('alert')).toContainText('Schedule store offline.');
  expect(scheduleDeleteCalls).toBe(0);
  failScheduleRead = false;
  await confirmA.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.keyboard.press('Escape');
  const afterSched = await (await page.request.get(gate.origin + '/api/schedules')).json();
  expect(afterSched.schedules.map((item) => item.prompt)).toEqual(['Tab B updated prompt']);

  // --- Part 2: Member New session with delayed background team detail GET + real PUT rebind ---
  gate.native.beforeApi = undefined;
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers: { Origin: gate.origin },
    data: {
      name: 'LagCheck',
      goal: 'Verify fresh session checks',
      members: [
        { handle: 'Lead', role: 'lead', duty: 'Lead', serverId, cwd: '/repo' },
        { handle: 'Kai', role: 'developer', duty: 'Code', serverId, cwd: '/repo' },
      ],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();
  const kai = store.members(id).find((m) => m.handle === 'Kai');
  store.saveSession(kai.id, { serverId, cwd: '/repo', sessionId: 'session-before-rebind', told: {} });
  await page.reload();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^LagCheck/ }).click();
  await page.getByRole('textbox', { name: 'Message the team' }).waitFor();
  await page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: 'Team settings', exact: true }).click();
  const form = page.getByRole('form', { name: 'Team settings' });
  await form.getByRole('tab', { name: /^Members/ }).click();
  await form.locator('.team-roster-row').filter({ hasText: 'Kai' }).click();
  const kaiGroup = page.getByRole('group', { name: 'Member Kai', exact: true });
  await kaiGroup.getByRole('button', { name: 'New session', exact: true }).click();
  const renewDialog = page.getByRole('dialog', { name: 'Start a new session for Kai?' });
  await expect(renewDialog).toBeVisible();

  // Hold background team detail GETs triggered by the WebSocket event so cached UI still believes
  // Kai is on session-before-rebind when Start new session is clicked; then allow renew()'s own fresh GET.
  let newSessionCalls = 0;
  let releaseDelayedGet;
  const delayedGet = new Promise((resolve) => { releaseDelayedGet = resolve; });
  let allowFreshTeamRead = false;
  let failFreshTeamRead = false;
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'POST' && req.path === `/teams/${id}/members/${kai.id}/new-session`) newSessionCalls++;
    if (req.method === 'GET' && req.path === `/teams/${id}`) {
      if (failFreshTeamRead) return res.status(503).json({ error: 'Team service unavailable.' });
      if (!allowFreshTeamRead) await delayedGet;
    }
    next();
  };

  const rebind = await page.request.put(`${gate.origin}/api/teams/${id}/members/${kai.id}/session`, {
    headers: { Origin: gate.origin },
    data: { serverId, sessionId: 'native' },
  });
  expect(rebind.ok(), await rebind.text()).toBe(true);
  await page.waitForTimeout(150);

  // Confirm button is still enabled because the background GET is held;
  // pre-submit fresh verification must catch the rebind and refuse to send new-session.
  await expect(renewDialog.getByRole('button', { name: 'Start new session', exact: true })).toBeEnabled();
  allowFreshTeamRead = true;
  await renewDialog.getByRole('button', { name: 'Start new session', exact: true }).click();
  await expect(renewDialog.getByRole('alert')).toContainText('session changed');
  expect(newSessionCalls).toBe(0);
  expect(store.session(kai.id)?.sessionId).toBe('native');
  releaseDelayedGet();
  await renewDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(renewDialog).toHaveCount(0);

  // Fresh read failure must also block new-session and keep Kai bound to 'native'.
  await kaiGroup.getByRole('button', { name: 'New session', exact: true }).click();
  await expect(renewDialog).toBeVisible();
  failFreshTeamRead = true;
  await renewDialog.getByRole('button', { name: 'Start new session', exact: true }).click();
  await expect(renewDialog.getByRole('alert')).toContainText('Team service unavailable.');
  expect(newSessionCalls).toBe(0);
  expect(store.session(kai.id)?.sessionId).toBe('native');
  failFreshTeamRead = false;
  await renewDialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  expect(nativeDialogs).toEqual([]);
});

test('remote Gate disconnect during schedule Delete reports unverified without deleting and preserves schedule after reconnect', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  let remoteOffline = false;
  let remoteDeletes = 0;
  const remoteToken = 'remote-gate-token';
  const remoteServerId = 'remote-srv-1';
  const remoteSchedule = {
    id: 'remote-sched-1',
    serverId: remoteServerId,
    sessionId: null,
    lastSessionId: null,
    prompt: 'Remote nightly backup',
    cwd: '/srv/app',
    time: '03:00',
    timeZone: 'UTC',
    weekday: null,
    intervalSeconds: 3600,
    nextRunAt: Date.now() + 1800_000,
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
  };
  const remoteApp = express();
  remoteApp.use((req, _res, next) => {
    if (remoteOffline) { req.socket.destroy(); return; }
    next();
  });
  remoteApp.use('/api', gateAuth(remoteToken, 'remote-gate-instance').router, express.json());
  remoteApp.get('/api/gate', (_req, res) => res.json({ protocol: 1, instanceId: 'remote-gate-instance' }));
  remoteApp.get('/api/monitor', (_req, res) => res.json({
    servers: [{
      id: remoteServerId, name: 'Remote Box', host: 'remote.example.test', port: 22, username: 'ops',
      tool: 'codex', toolName: 'Codex', state: 'connected', sessions: [], hasMore: false,
    }],
  }));
  remoteApp.get('/api/servers', (_req, res) => res.json([]));
  remoteApp.get('/api/schedules', (_req, res) => res.json({ schedules: [remoteSchedule], unavailable: [] }));
  remoteApp.delete(`/api/servers/${remoteServerId}/schedules/${remoteSchedule.id}`, (_req, res) => {
    remoteDeletes++;
    res.sendStatus(204);
  });
  const remoteHttp = createServer(remoteApp);
  remoteHttp.listen(0, '127.0.0.1');
  await once(remoteHttp, 'listening');
  const remoteUrl = `http://127.0.0.1:${remoteHttp.address().port}`;
  let gatewayId;

  try {
    await gate.open(page);
    const added = await page.request.post(`${gate.origin}/api/gateways`, {
      data: { name: 'Remote Gate', url: remoteUrl, token: remoteToken },
    });
    expect(added.status(), await added.text()).toBe(201);
    gatewayId = (await added.json()).id;

    await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
    const list = page.getByRole('dialog', { name: 'Scheduled prompts' });
    await expect(list.getByText('Remote nightly backup')).toBeVisible();
    await list.getByRole('button', { name: 'More for Remote nightly backup' }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete this schedule?' });
    await expect(confirm).toBeVisible();

    // Disconnect the remote Gate before confirming deletion.
    remoteOffline = true;
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(confirm.getByRole('alert')).toHaveText('Could not reach Remote Gate to verify this schedule, so nothing was deleted.');
    await expect(confirm.getByRole('alert')).not.toContainText('already removed');
    await expect(confirm.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
    expect(remoteDeletes).toBe(0);

    // Cancelling keeps the schedule visible in the list (not shown as deleted) alongside the unavailable notice.
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(list.getByText('Remote nightly backup')).toBeVisible();
    await expect(list.getByText('Could not load schedules from Remote Gate.')).toBeVisible();

    // Reconnect remote Gate: unavailable notice clears and schedule remains intact and enabled.
    remoteOffline = false;
    await expect(list.getByText('Could not load schedules from Remote Gate.')).toHaveCount(0);
    await expect(list.getByText('Remote nightly backup')).toBeVisible();
    await expect(list.getByRole('switch', { name: 'Remote nightly backup' })).toBeChecked();
    const afterReconnect = await (await page.request.get(`${gate.origin}/api/schedules`)).json();
    expect(afterReconnect.unavailable).toEqual([]);
    expect(afterReconnect.schedules.some((item) => item.prompt === 'Remote nightly backup' && item.nextRunAt !== null)).toBe(true);
    expect(remoteDeletes).toBe(0);

    expect(nativeDialogs).toEqual([]);
  } finally {
    remoteOffline = false;
    if (gatewayId) await page.request.delete(`${gate.origin}/api/gateways/${gatewayId}`).catch(() => {});
    remoteHttp.closeAllConnections();
    await new Promise((resolve) => remoteHttp.close(resolve));
  }
});

test('schedule Delete stays unverified and keeps the row when an unavailable server name does not match the renamed server', async ({ page, gate }) => {
  const nativeDialogs = failOnNativeDialog(page);
  await gate.open(page);
  const created = await page.request.post(gate.sessionUrl + '/schedules', {
    data: { cwd: '/repo', prompt: 'Renamed server job', timeZone: 'UTC', weekday: null, intervalSeconds: 3600 },
  });
  expect(created.status(), await created.text()).toBe(201);

  let serverDisconnected = false;
  let deleteCalls = 0;
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'DELETE' && req.path.includes('/schedules/')) deleteCalls++;
    if (serverDisconnected && req.method === 'GET' && req.path === '/schedules') {
      return res.json({ schedules: [], unavailable: ['Older Account Name'] });
    }
    next();
  };

  await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
  const list = page.getByRole('dialog', { name: 'Scheduled prompts' });
  await expect(list.getByText('Renamed server job')).toBeVisible();
  await list.getByRole('button', { name: 'More for Renamed server job' }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete this schedule?' });
  await expect(confirm).toBeVisible();

  // Monitor shows "Development" while unavailable reports "Older Account Name" (e.g. after rename).
  serverDisconnected = true;
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('Could not reach Older Account Name to verify this schedule, so nothing was deleted.');
  await expect(confirm.getByRole('alert')).not.toContainText('already removed');
  await expect(confirm.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
  expect(deleteCalls).toBe(0);

  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(list.getByText('Renamed server job')).toBeVisible();
  await expect(list.getByText('Could not load schedules from Older Account Name.')).toBeVisible();

  // Once the unavailable server recovers, the schedule remains intact and enabled.
  serverDisconnected = false;
  await expect(list.getByText('Could not load schedules from Older Account Name.')).toHaveCount(0);
  await expect(list.getByText('Renamed server job')).toBeVisible();
  await expect(list.getByRole('switch', { name: 'Renamed server job' })).toBeChecked();
  expect(deleteCalls).toBe(0);

  expect(nativeDialogs).toEqual([]);
});

for (const input of ['mouse', 'touch', 'keyboard']) test.describe(`confirmation by ${input}`, () => {
  test.use({ hasTouch: input === 'touch', isMobile: input === 'touch', viewport: { width: input === 'touch' ? 390 : 1280, height: 844 } });
  test('the safe button has the focus, and a focus ring only for the keyboard', async ({ page, gate }) => {
    await gate.open(page);
    const created = await page.request.post(gate.sessionUrl + '/schedules', {
      data: { cwd: '/repo', prompt: 'Nightly check', timeZone: 'UTC', weekday: null, intervalSeconds: 3600 },
    });
    expect(created.status(), await created.text()).toBe(201);
    const press = async (control) => {
      if (input === 'keyboard') { await control.focus(); await page.keyboard.press('Enter'); }
      else if (input === 'touch') await control.tap();
      else await control.click();
    };
    if (input === 'touch') await press(page.getByRole('button', { name: 'Open sidebar', exact: true }));
    await press(page.getByRole('button', { name: 'Scheduled prompts', exact: true }));
    await press(page.getByRole('button', { name: 'More for Nightly check' }));
    await press(page.getByRole('menuitem', { name: 'Delete', exact: true }));
    const cancel = page.getByRole('dialog', { name: 'Delete this schedule?' }).getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeFocused();
    await expect(cancel).toHaveCSS('outline-style', input === 'keyboard' ? 'solid' : 'none');
    // The first key brings the ring back.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(cancel).toBeFocused();
    await expect(cancel).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Escape');
    await expect(cancel).toHaveCount(0);

    // Opened by a plain button too, above another dialog.
    if (input === 'touch') return;
    await page.keyboard.press('Escape');
    await press(page.getByRole('button', { name: /^Manage Development/ }));
    await press(page.getByRole('menuitem', { name: 'Edit Development' }));
    await press(page.getByRole('dialog', { name: 'Edit server' }).getByRole('button', { name: /^Remove / }));
    const keep = page.getByRole('dialog', { name: 'Remove Development?' }).getByRole('button', { name: 'Cancel', exact: true });
    await expect(keep).toBeFocused();
    await expect(keep).toHaveCSS('outline-style', input === 'keyboard' ? 'solid' : 'none');
  });
});
