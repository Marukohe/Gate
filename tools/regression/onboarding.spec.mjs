import { mkdirSync } from 'node:fs';
import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test.use({ serviceWorkers: 'block' });

const token = 'test-access-token';
const shots = process.env.ONBOARDING_SHOTS;
// Whole-screen pictures at both widths and in both themes, only on request.
async function shot(page, name, info) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  const size = page.viewportSize();
  for (const [width, height] of [[1280, 800], [390, 844]]) for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width, height });
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark');
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${shots}/${info.project.name}-${name}-${width}-${theme}.png` });
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize(size);
}
const signIn = async (page, gate) => expect((await page.request.post(gate.origin + '/api/auth', { data: { token }, headers: { origin: gate.origin } })).status()).toBe(204);

const box = { host: '192.168.1.10', port: 22, username: 'dev', createdAt: 1, sessions: [], hasMore: false };
const catalog = [['codex', 'Codex'], ['claude', 'Claude Code'], ['opencode', 'OpenCode']].map(([id, name]) => ({ id, name }));
const account = (extra) => ({ ...box, id: 'box', name: 'Dev box', tool: 'ssh', state: 'connected', installableTools: catalog, ...extra });
const tool = (id, toolName, extra) => ({ ...box, id: 'box-' + id, name: 'Dev box', tool: id, toolName, state: 'connected', ...extra });
const session = (id, name) => ({ id, name, cwd: '/work/my-app', preview: '', updatedAt: 1, state: 'idle', canInput: true });

/** Answers the reads of one invented machine. Everything else still reaches the test Gate. */
async function machine(page, servers) {
  const state = { servers, logins: {}, loginReads: 0, loginParams: [], created: [] };
  await page.route('**/api/monitor', (route) => route.fulfill({ json: { servers: state.servers, gateways: [], teamSessions: true, simpleMode: true } }));
  await page.route('**/api/servers', (route) => route.fulfill({ json: state.servers.filter((server) => server.tool !== 'ssh')
    .map((server) => ({ ...server, authType: 'privateKey', sshAccountId: 'box', defaultWorkingDir: '/work/my-app' })) }));
  await page.route('**/api/servers/box/ai-tools?*', async (route) => {
    const login = new URL(route.request().url()).searchParams.get('login');
    if (login) { state.loginReads++; if (state.loginFails) return route.fulfill({ status: 500, json: { error: 'No answer' } }); }
    return route.fulfill({ json: { platform: 'linux-x64', tools: catalog.map(({ id, name }) => {
      const connected = state.servers.some((server) => server.tool === id);
      return { id, name, source: '', state: connected ? 'installed' : 'missing', ...(connected && { version: '1.0.0', connectionId: 'box-' + id }), ...state.logins[id] };
    }) } });
  });
  await page.route('**/api/servers/box-*/folders*', (route) => route.fulfill({ json: { path: '/work/my-app', folders: [], truncated: false } }));
  await page.route('**/api/servers/box-*/git/**', (route) => route.fulfill({ json: null }));
  await page.route('**/api/servers/box-*/sessions', (route) => {
    state.created.push(route.request().postDataJSON());
    return state.create ? route.fulfill(state.create) : route.fulfill({ status: 500, json: { error: 'Unexpected send' } });
  });
  await page.routeWebSocket('**/ws/terminal?*', (socket) => {
    state.terminalUrl = socket.url();
    state.cols = Number(new URL(socket.url()).searchParams.get('cols'));
    socket.onMessage((data) => { if (typeof data === 'string') state.cols = JSON.parse(data).cols ?? state.cols; });
    socket.send(JSON.stringify({ type: 'ready', cwd: 'Codex', terminalId: 'login' }));
    setTimeout(() => socket.send(Buffer.from(state.output?.(socket.url()) ?? 'Open this link in your browser\r\nhttps://auth.example.com/device\r\n')), 40);
    state.exit = () => socket.close({ code: 1000, reason: 'Shell exited' });
  });
  return state;
}
const signedOut = { loginRequired: true, signedIn: false };
const signedInTool = { loginRequired: true, signedIn: true };

test.describe('sign-in link', () => {
  test('signs in and leaves no token in the address, history, storage or requests', async ({ page, gate }) => {
    const urls = [], logs = [];
    page.on('request', (request) => urls.push(request.url()));
    page.on('console', (message) => logs.push(message.text()));
    await page.goto('about:blank');
    await page.goto(`${gate.origin}/#token=${encodeURIComponent(token)}`);
    await expect(page.getByRole('heading', { name: 'No conversation open', exact: true })).toBeVisible();
    expect(page.url()).toBe(gate.origin + '/');
    expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, document.cookie]))).not.toContain(token);
    expect(await page.evaluate(() => performance.getEntriesByType('navigation')[0].name)).not.toContain('password');
    expect(urls.join() + logs.join()).not.toContain(token);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'No conversation open', exact: true })).toBeVisible();
    await page.goBack();
    await page.goForward();
    expect(page.url()).toBe(gate.origin + '/');
  });

  test('a wrong token shows the usual sign-in page and typing still works', async ({ page, gate }) => {
    for (const hash of ['#token=wrong', '#token=%E0%A4%A']) {
      await page.goto('about:blank');
      await page.goto(gate.origin + '/' + hash);
      await expect(page.getByRole('alert')).toHaveText('Invalid access token.');
      expect(page.url()).toBe(gate.origin + '/');
    }
    await page.getByLabel('Access token', { exact: true }).fill(token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'No conversation open', exact: true })).toBeVisible();
  });

  test('an unreachable Gate says so', async ({ page, gate }) => {
    await page.route('**/api/auth', (route) => route.request().method() === 'POST' ? route.abort() : route.continue());
    await page.goto(`${gate.origin}/#token=${token}`);
    await expect(page.getByRole('alert')).toHaveText('Could not reach Gate.');
    expect(page.url()).toBe(gate.origin + '/');
  });

  test('an open page keeps its conversation and draft, and other addresses still work', async ({ page, gate }) => {
    await gate.open(page);
    const conversation = page.url();
    await page.getByLabel('Message', { exact: true }).fill('Keep this');
    let writes = 0;
    page.on('request', (request) => { if (request.url().endsWith('/api/auth') && request.method() === 'POST') writes++; });
    await page.evaluate(() => { location.hash = '#token=wrong'; });
    await expect.poll(() => page.url()).toBe(conversation);
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep this');
    await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
    expect(writes).toBe(0);
    await page.evaluate(() => { location.hash = '#new/unknown'; });
    await expect(page.getByText('Server unavailable.', { exact: true })).toBeVisible();
  });

  test('a link signs an expired page in again and stays on its conversation', async ({ page, gate, context }) => {
    await gate.open(page);
    const conversation = page.url();
    await context.clearCookies();
    await expect(page.getByRole('dialog', { name: 'Sign in again' })).toBeVisible();
    await page.evaluate(() => { location.hash = '#token=wrong'; });
    await expect(page.getByRole('alert')).toHaveText('Invalid access token.');
    await page.evaluate((value) => { location.hash = '#token=' + value; }, token);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
    expect(page.url()).toBe(conversation);
  });
});

test.describe('add server', () => {
  async function openDialog(page, gate) {
    await signIn(page, gate);
    await machine(page, []);
    const state = { answers: [], sent: [] };
    await page.route('**/api/ssh/hosts', (route) => route.fulfill({ json: { hosts: ['dev-box'], local: null } }));
    await page.route('**/api/ssh/hosts/dev-box', (route) => route.fulfill({ json: { alias: 'dev-box', host: '192.168.1.10', port: 22, username: 'dev',
      identityFiles: ['/home/me/.ssh/id_ed25519', '/home/me/.ssh/id_plain'], encryptedKeys: ['/home/me/.ssh/id_ed25519'] } }));
    await page.route('**/api/ssh/accounts', (route) => {
      state.sent.push(route.request().postDataJSON());
      return route.fulfill(state.answers.shift() ?? { status: 201, json: account() });
    });
    await page.goto(gate.origin);
    await page.locator('main').getByRole('button', { name: 'Add server', exact: true }).click();
    return state;
  }
  const choose = async (page, label, option) => {
    await page.getByLabel(label, { exact: true }).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  };
  const failed = (body) => ({ status: 400, json: { error: 'Original text from Gate.', ...body } });
  const field = (page, name) => page.locator(`#server-form [name="${name}"]`);

  test('a configured key with a passphrase asks for it at once', async ({ page, gate }, info) => {
    const state = await openDialog(page, gate);
    await choose(page, 'Machine', 'dev-box');
    const passphrase = page.getByLabel('Passphrase for id_ed25519', { exact: true });
    await expect(passphrase).toBeFocused();
    await expect(field(page, 'host')).toBeHidden();
    await shot(page, 'passphrase', info);
    state.answers.push(failed({ errorCode: 'passphrase_incorrect' }));
    await passphrase.fill('not this');
    await passphrase.press('Enter');
    await expect(page.getByRole('alert')).toHaveText('This passphrase is not right.Try again, or choose another key.');
    await expect(passphrase).toBeFocused();
    await expect(passphrase).toHaveAttribute('aria-invalid', 'true');
    await expect(passphrase).toHaveValue('not this');
    await shot(page, 'passphrase-wrong', info);
    // Another key of the same host does not need one.
    await page.getByText('dev@192.168.1.10:22', { exact: true }).click();
    await choose(page, 'Configured SSH keys', '/home/me/.ssh/id_plain');
    await expect(page.getByLabel(/^Passphrase/)).toHaveCount(0);
    await page.getByRole('dialog').getByRole('button', { name: 'Add server', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(state.sent.map((body) => body.passphrase)).toEqual(['not this', undefined]);
  });

  test('a typed key path asks only after Gate found the passphrase', async ({ page, gate }) => {
    const state = await openDialog(page, gate);
    await choose(page, 'Machine', 'Enter manually…');
    for (const [name, value] of [['name', 'Dev box'], ['host', '192.168.1.10'], ['username', 'dev'], ['privateKeyPath', '~/.ssh/id_work']]) await field(page, name).fill(value);
    await expect(page.getByLabel(/^Passphrase/)).toHaveCount(0);
    state.answers.push(failed({ errorCode: 'passphrase_required' }));
    await field(page, 'privateKeyPath').press('Enter');
    const passphrase = page.getByLabel('Passphrase for id_work', { exact: true });
    await expect(passphrase).toBeFocused();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await passphrase.fill('secret words');
    await passphrase.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(state.sent[1]).toMatchObject({ passphrase: 'secret words', privateKeyPath: '~/.ssh/id_work' });
  });

  test('every known failure names its cause, the next step and the field, and keeps the input', async ({ page, gate }, info) => {
    const state = await openDialog(page, gate);
    await choose(page, 'Machine', 'Enter manually…');
    const values = { name: 'Dev box', host: 'dev-box.locl', port: '2222', username: 'dev', privateKeyPath: '~/.ssh/id_work' };
    for (const [name, value] of Object.entries(values)) await field(page, name).fill(value);
    const add = page.getByRole('dialog').getByRole('button', { name: 'Add server', exact: true });
    for (const [body, text, invalid] of [
      [{ errorCode: 'auth_failed' }, 'The server did not accept this key.Check the username, or add the public key to ~/.ssh/authorized_keys on the server.', ['username', 'privateKeyPath']],
      [{ errorCode: 'key_not_found' }, 'There is no key at ~/.ssh/id_work.Enter a path on the machine running Gate.', ['privateKeyPath']],
      [{ errorCode: 'key_unreadable' }, 'Gate cannot read ~/.ssh/id_work.Check the path and its permissions on the machine running Gate.', ['privateKeyPath']],
      [{ errorCode: 'key_invalid' }, 'This file is not a private key.Choose another file.', ['privateKeyPath']],
      [{ errorCode: 'host_not_found' }, 'Cannot find dev-box.locl.Check the host name.', ['host']],
      [{ errorCode: 'connection_refused' }, 'Nothing answers on port 2222.Check the port, and that SSH is running on the server.', ['port']],
      [{ errorCode: 'timeout' }, 'dev-box.locl did not answer.Check the address, and that the server is on and can be reached from the machine running Gate.', ['host']],
      [{ errorCode: 'not_ssh' }, 'Port 2222 is not an SSH port.Check the port. SSH usually uses 22.', ['port']],
      [{ errorCode: 'unsupported_system', system: 'FreeBSD', arch: 'armv7l' }, 'Gate cannot run on this server.It has FreeBSD on armv7l. Gate needs Linux or macOS on x64 or arm64.', []],
      [{ errorCode: 'unsupported_system' }, 'Gate cannot run on this server.Gate needs Linux or macOS on x64 or arm64.', []],
      [{ errorCode: 'other' }, 'Could not connect.DetailsOriginal text from Gate.', []],
      // An older Gate, or a code this page does not know.
      [{}, 'Original text from Gate.', []],
      [{ errorCode: 'something_new' }, 'Original text from Gate.', []],
    ]) {
      state.answers.push(failed(body));
      await add.click();
      await expect(page.getByRole('alert')).toHaveText(text);
      expect(await page.locator('#server-form [aria-invalid="true"]').evaluateAll((nodes) => nodes.map((node) => node.name))).toEqual(invalid);
      if (invalid[0]) {
        await expect(field(page, invalid[0])).toBeFocused();
        const red = await page.evaluate(() => { const probe = document.createElement('i'); probe.style.color = 'var(--destructive)'; document.body.append(probe); const { color } = getComputedStyle(probe); probe.remove(); return color; });
        await expect(field(page, invalid[0])).toHaveCSS('border-top-color', red);
        await expect(field(page, invalid[0])).toHaveCSS('outline-color', red);
      }
      for (const [name, value] of Object.entries(values)) await expect(field(page, name)).toHaveValue(value);
      if (body.errorCode === 'auth_failed') await shot(page, 'failed-key', info);
    }
    await choose(page, 'Authentication', 'Password');
    await field(page, 'password').fill('guess');
    state.answers.push(failed({ errorCode: 'auth_failed' }));
    await add.click();
    await expect(page.getByRole('alert')).toHaveText('Wrong username or password.Check both, then try again.');
    await expect(field(page, 'password')).toHaveValue('guess');
  });

  test('a failure inside the folded connection opens it', async ({ page, gate }) => {
    const state = await openDialog(page, gate);
    await choose(page, 'Machine', 'dev-box');
    await page.getByLabel('Passphrase for id_ed25519', { exact: true }).fill('right');
    state.answers.push(failed({ errorCode: 'connection_refused' }));
    await page.getByRole('dialog').getByRole('button', { name: 'Add server', exact: true }).click();
    await expect(field(page, 'port')).toBeFocused();
    await expect(page.getByLabel('Passphrase for id_ed25519', { exact: true })).toHaveValue('right');
  });

  test('editing keeps a saved passphrase until the key changes', async ({ page, gate }) => {
    await signIn(page, gate);
    await machine(page, [account(), tool('codex', 'Codex')]);
    const saved = { ...account(), authType: 'privateKey', privateKeyPath: '~/.ssh/id_ed25519', hasPassword: false, hasPassphrase: true };
    await page.route('**/api/servers', (route) => route.fulfill({ json: [saved] }));
    let body;
    await page.route('**/api/ssh/accounts/box', (route) => { body = route.request().postDataJSON(); return route.fulfill({ json: saved }); });
    await page.goto(gate.origin);
    await page.getByRole('button', { name: 'Manage Dev box', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit Dev box', exact: true }).click();
    const passphrase = page.getByLabel(/^Passphrase for id_ed25519/);
    await expect(passphrase).toHaveAttribute('placeholder', 'Leave empty to keep saved passphrase');
    await field(page, 'privateKeyPath').fill('~/.ssh/id_new');
    await expect(page.getByLabel(/^Passphrase/)).toHaveCount(0);
    await field(page, 'privateKeyPath').fill('~/.ssh/id_ed25519');
    await expect(passphrase).toBeVisible();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(body).not.toHaveProperty('passphrase');
  });
});

test('the first server leads to the first conversation', async ({ page, gate }, info) => {
  await signIn(page, gate);
  const state = await machine(page, [account({ state: 'connecting', installableTools: undefined })]);
  await page.goto(gate.origin);
  const main = page.locator('main');
  const side = page.getByRole('region', { name: 'Dev box sessions', exact: true });
  await expect(main.getByRole('heading')).toHaveText('Setting up Dev box…');
  await expect(side).toContainText('Setting up Gate…');
  await expect(page.getByRole('button', { name: /Install AI tool|New conversation/ })).toHaveCount(0);
  await shot(page, 'setup', info);
  state.servers = [account()];
  await expect(main.getByRole('heading')).toHaveText('Dev box is connected');
  await main.getByRole('button', { name: 'Install AI tool', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'AI tools', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(side.getByRole('button', { name: 'Install AI tool', exact: true })).toBeVisible();
  state.servers = [account(), tool('codex', 'Codex'), tool('claude', 'Claude Code')];
  await expect(main.getByRole('heading')).toHaveText('Dev box is ready');
  await expect(main).toContainText('Codex and Claude Code are installed.');
  await shot(page, 'ready', info);
  await side.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused();
  await page.goBack();
  await main.getByRole('button', { name: 'New conversation', exact: true }).press('Enter');
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused();
  await page.goBack();
  // Once there is a conversation the button in the sidebar goes away.
  state.servers = [account(), tool('codex', 'Codex', { sessions: [session('one', 'Fix the build')] })];
  await expect(main.getByRole('heading')).toHaveText('No conversation open');
  await expect(side.getByRole('button', { name: 'New conversation', exact: true })).toHaveCount(0);
  const other = { host: '192.168.1.11', name: 'Build server' };
  state.servers = [...state.servers, account({ ...other, id: 'other' }), tool('codex', 'Codex', { ...other, id: 'other-codex' })];
  await expect(page.getByRole('region', { name: 'Build server sessions' })).toBeVisible();
  await main.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(page.getByRole('menuitem')).toHaveText(['Dev box', 'Build server']);
  await shot(page, 'choose-server', info);
  await page.getByRole('menuitem', { name: 'Build server', exact: true }).click();
  await expect(page.getByRole('main', { name: 'New conversation' })).toContainText('Build server');
});

test('a tool without a sign-in says so before sending and returns to the draft', async ({ page, gate }, info) => {
  await signIn(page, gate);
  const state = await machine(page, [account(), tool('codex', 'Codex'), tool('claude', 'Claude Code')]);
  state.logins = { codex: signedOut, claude: signedOut };
  await page.goto(gate.origin);
  await page.locator('main').getByRole('button', { name: 'New conversation', exact: true }).click();
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Add a usage section');
  const line = page.locator('.sign-line');
  await expect(line).toContainText('Codex is not signed in on Dev box.');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await expect(send).toBeDisabled();
  await message.press('Enter');
  await shot(page, 'draft', info);
  await page.getByLabel('Tool', { exact: true }).click();
  await expect(page.getByRole('option')).toHaveText(['Codex Sign in', 'Claude Code Sign in', 'OpenCode Install', 'AI tools…']);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}-draft-tools-1280-light.png` });
  await page.keyboard.press('Escape');
  const reads = state.loginReads;
  // The monitor polls every three seconds and must not ask again.
  await page.waitForTimeout(3500);
  expect(state.loginReads).toBe(reads);
  // Ending the window without a sign-in changes nothing.
  await line.getByRole('button', { name: 'Sign in', exact: true }).click();
  const window = page.getByRole('dialog', { name: 'Sign in to Codex', exact: true });
  await expect(window).toBeVisible();
  await expect.poll(() => state.terminalUrl ?? '').toContain('login%3Acodex');
  await page.waitForTimeout(300);
  await shot(page, 'sign-in', info);
  state.exit();
  await expect(window).toHaveCount(0);
  await expect(line.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await expect(send).toBeDisabled();
  await line.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(window).toBeVisible();
  state.logins = { ...state.logins, codex: signedInTool };
  await page.waitForTimeout(300);
  state.exit();
  await expect(line).toHaveCount(0);
  await expect(message).toHaveValue('Add a usage section');
  await expect(send).toBeEnabled();
  await page.waitForTimeout(300);
  expect(state.created).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test('new buttons are easy to touch and nothing is wider than the screen', async ({ page, gate }, info) => {
    await signIn(page, gate);
    const state = await machine(page, [account(), tool('codex', 'Codex'), tool('claude', 'Claude Code')]);
    state.logins = { codex: signedOut, claude: signedOut };
    await page.goto(gate.origin);
    const reach = (target) => target.evaluate((node) => {
      const box = node.getBoundingClientRect(), x = box.left + box.width / 2;
      const hits = (y) => node.contains(document.elementFromPoint(x, y));
      let top = box.top, bottom = box.bottom - 1;
      while (hits(top - 1)) top--;
      while (hits(bottom + 1)) bottom++;
      return bottom - top + 1;
    });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    const start = page.getByRole('region', { name: 'Dev box sessions', exact: true }).getByRole('button', { name: 'New conversation', exact: true });
    await expect(start).toBeVisible();
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    expect(await reach(start)).toBeGreaterThanOrEqual(44);
    await start.tap();
    const line = page.locator('.sign-line');
    await expect(line).toBeVisible();
    expect(await reach(line.getByRole('button', { name: 'Sign in', exact: true }))).toBeGreaterThanOrEqual(44);
    expect(await fits()).toBe(true);
    if (shots) await page.screenshot({ path: `${shots}/${info.project.name}-touch-draft-390-light.png` });
    await page.getByLabel('Tool', { exact: true }).tap();
    await expect(page.getByRole('option')).toHaveCount(4);
    expect((await page.getByRole('option').first().boundingBox()).height).toBeGreaterThanOrEqual(44);
    if (shots) await page.screenshot({ path: `${shots}/${info.project.name}-touch-tools-390-light.png` });
  });
});

test('an unknown or optional sign-in never keeps a message back', async ({ page, gate }) => {
  await signIn(page, gate);
  const state = await machine(page, [account(), tool('codex', 'Codex')]);
  for (const login of [{ signedIn: false }, { loginRequired: true }, { loginRequired: false, signedIn: false }, 'fails']) {
    state.loginFails = login === 'fails';
    state.logins = { codex: login === 'fails' ? {} : login };
    const reads = state.loginReads;
    await page.goto(gate.origin);
    await page.reload();
    await page.locator('main').getByRole('button', { name: 'New conversation', exact: true }).click();
    await page.getByLabel('Message', { exact: true }).fill('Go');
    await expect.poll(() => state.loginReads).toBeGreaterThan(reads);
    await page.waitForTimeout(150);
    await expect(page.locator('.sign-line')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  }
});

test('the draft starts with a tool that is signed in, but never replaces a choice', async ({ page, gate }) => {
  await signIn(page, gate);
  const state = await machine(page, [account(), tool('codex', 'Codex'), tool('claude', 'Claude Code')]);
  state.logins = { codex: signedOut, claude: signedInTool };
  await page.goto(gate.origin);
  await page.locator('main').getByRole('button', { name: 'New conversation', exact: true }).click();
  const picker = page.getByLabel('Tool', { exact: true });
  await expect(picker).toHaveText('Claude Code');
  await picker.click();
  await page.getByRole('option', { name: /^Codex/ }).click();
  await expect(page.locator('.sign-line')).toContainText('Codex is not signed in');
  await page.waitForTimeout(300);
  await expect(picker).toHaveText('Codex');
});

test('a first message refused for a missing sign-in keeps the text', async ({ page, gate }, info) => {
  await signIn(page, gate);
  const state = await machine(page, [account(), tool('codex', 'Codex')]);
  state.create = { status: 400, json: { error: '401 Unauthorized', errorCode: 'signed_out' } };
  await page.goto(gate.origin);
  await page.locator('main').getByRole('button', { name: 'New conversation', exact: true }).click();
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Add a usage section');
  await message.press('Enter');
  const failure = page.locator('.sign-fail');
  await expect(failure).toContainText('Codex is not signed in on Dev box, so it did not start.');
  await expect(page.locator('.sign-line')).toHaveCount(0);
  await expect(message).toHaveValue('Add a usage section');
  await expect(page.getByText('401 Unauthorized')).toHaveCount(0);
  await failure.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(failure.locator('pre')).toHaveText('401 Unauthorized');
  await shot(page, 'first-refused', info);
  // Without a sign-in, or without an answer, the failure and its details stay.
  const login = async (logins) => {
    state.exit = undefined;
    await failure.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect.poll(() => typeof state.exit).toBe('function');
    await page.waitForTimeout(300);
    state.logins = logins;
    state.exit();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };
  await login({ codex: {} });
  await expect(failure.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await expect(failure.locator('pre')).toHaveText('401 Unauthorized');
  await login({ codex: signedInTool });
  await expect(failure).toHaveText('Codex is signed in. Send your message again.');
  await expect(message).toHaveValue('Add a usage section');
  await shot(page, 'first-refused-signed-in', info);
  expect(state.created).toHaveLength(1);
});

test('a turn that failed for a missing sign-in offers it and gives the message back once', async ({ page, gate }, info) => {
  await signIn(page, gate);
  const work = session('one', 'my-app');
  const state = await machine(page, [account(), tool('codex', 'Codex', { sessions: [work] })]);
  state.logins = { codex: signedOut };
  const detail = { session: work, items: [], requests: [], toolName: 'Codex', turnId: null, capabilities: { rename: true, images: true, steer: true, models: false, effort: false, interrupt: true } };
  detail.items = [{ id: 'user-0', kind: 'user', text: 'Hello' }, { id: 'reply-0', kind: 'assistant', text: 'A normal reply' }];
  const inputs = [];
  await page.route('**/api/servers/box-codex/sessions/one*', (route) => route.fulfill({ json: detail }));
  await page.route('**/api/servers/box-codex/sessions/one/**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/servers/box-codex/sessions/one/input', (route) => {
    const { text, images } = route.request().postDataJSON();
    inputs.push(text);
    const n = inputs.length;
    const before = [...detail.items, { id: 'user-' + n, kind: 'user', text, images }];
    // Some tools answer in their own words first.
    detail.items = [...before, { id: 'words-' + n, kind: 'assistant', text: 'Not logged in · Please run /login' }];
    detail.session = { ...work, state: 'running' };
    setTimeout(() => { detail.items = [...detail.items, { id: 'error-' + n, kind: 'notice', text: 'Turn failed: Not logged in · Please run /login', errorCode: 'signed_out' }];
      detail.session = { ...work, state: 'error' }; }, 1500);
    return route.fulfill({ json: { turnId: 't' + n } });
  });
  await page.goto(`${gate.origin}/#session/box-codex/one`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(message).toBeEnabled();
  await message.fill('Add a usage section');
  await page.getByLabel('Attachment files').setInputFiles({ name: 'plan.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await expect(page.getByLabel('Attachments').getByRole('img')).toHaveCount(1);
  await message.press('Enter');
  const failure = page.locator('.sign-fail');
  await expect(failure).toContainText('Codex is not signed in on Dev box, so it did not start.');
  await expect(page.getByText('/login')).toHaveCount(0);
  await expect(page.getByText('A normal reply', { exact: true })).toBeVisible();
  await expect(message).toHaveValue('Add a usage section');
  await expect(page.getByLabel('Attachments').getByRole('img')).toHaveCount(1);
  await shot(page, 'failed', info);
  await failure.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(failure.locator('pre')).toHaveText('Not logged in · Please run /login');
  // Text the user clears or writes afterwards stays theirs.
  await message.fill('');
  await page.waitForTimeout(3300);
  await expect(message).toHaveValue('');
  await message.fill('Something new');
  await failure.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Sign in to Codex', exact: true })).toBeVisible();
  await expect.poll(() => typeof state.exit).toBe('function');
  await page.waitForTimeout(300);
  state.logins = { codex: signedInTool };
  state.exit();
  await expect(failure).toHaveText('Codex is signed in. Send your message again.');
  await expect(page.getByText('Not logged in')).toHaveCount(0);
  await expect(message).toHaveValue('Something new');
  await shot(page, 'failed-signed-in', info);
  expect(inputs).toHaveLength(1);
});

test('each sign-in window starts empty and shows every column', async ({ page, gate }, info) => {
  test.slow();
  await signIn(page, gate);
  const state = await machine(page, [account(), tool('codex', 'Codex'), tool('claude', 'Claude Code')]);
  state.logins = { codex: signedOut, claude: signedOut };
  const url = 'https://claude.example.com/oauth/authorize?code=true&client_id=22flN3FHcaK32NSxNJiTu6sWSbduLlXWU&state=COayE6jvQ8'.repeat(3);
  // The last row is as wide as the terminal says it is and ends in a coloured cell.
  const ruler = () => '\r\n' + ' '.repeat(state.cols - 1) + '\x1b[48;2;17;111;201m \x1b[0m\r\n';
  state.output = (address) => (address.includes('claude') ? `Browser did not open? Use this link:\r\n${url}\r\n\r\nPaste code here if prompted > `
    : 'Open this link in your browser:\r\nhttps://auth.example.com/codex/device\r\nEnter this one-time code:\r\nDEMO-10035\r\nDo not share the code. Waiting for sign-in…') + ruler();
  const canvas = page.locator('.terminal-screen canvas');
  // The coloured cell must be whole, and nothing around it may be cut off by the frame.
  const lastCell = () => canvas.evaluate((node) => {
    const scale = node.width / node.getBoundingClientRect().width;
    const { data, width, height } = node.getContext('2d').getImageData(0, 0, node.width, node.height);
    const xs = [];
    for (let y = 0; y < height && !xs.length; y++) for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (data[at] === 17 && data[at + 1] === 111 && data[at + 2] === 201) xs.push(x);
    }
    const right = node.getBoundingClientRect().left + (xs.at(-1) + 1) / scale;
    return { width: xs.length / scale, end: (xs.at(-1) + 1) / scale, inside: right <= node.parentElement.getBoundingClientRect().right };
  });
  const picture = () => canvas.evaluate((node) => node.toDataURL());
  const show = async (name) => {
    await page.getByLabel('Tool', { exact: true }).click();
    await page.getByRole('option', { name: new RegExp('^' + name) }).click();
    await page.locator('.sign-line').getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Sign in to ' + name, exact: true })).toBeVisible();
    await expect.poll(async () => (await lastCell()).width).toBe(8);
    expect(await lastCell()).toEqual({ width: 8, end: state.cols * 8, inside: true });
    await page.waitForTimeout(200);
    return picture();
  };
  const leave = async () => {
    await page.getByRole('dialog').getByRole('button', { name: 'End terminal', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.sign-line').getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  };
  for (const width of [1280, 390, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const seen = {};
    for (const order of [['Claude Code', 'Codex'], ['Codex', 'Claude Code']]) {
      // A fresh page, so the first window has nothing before it.
      await page.goto(gate.origin);
      await page.reload();
      await page.getByRole('button', { name: 'New conversation', exact: true }).filter({ visible: true }).first().click();
      for (const [place, name] of order.entries()) {
        const image = await show(name);
        if (place === 0) seen[name] = image; else seen[name + ' second'] = image;
        if (shots) await page.screenshot({ path: `${shots}/${info.project.name}-login-${order[0] === 'Codex' ? 'codex' : 'claude'}-first-${place + 1}-${width}.png` });
        await leave();
      }
    }
    expect(seen['Codex second'] === seen.Codex).toBe(true);
    expect(seen['Claude Code second'] === seen['Claude Code']).toBe(true);
  }
});
