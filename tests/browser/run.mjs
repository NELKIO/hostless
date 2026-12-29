// End-to-end scenarios in two isolated Chromium profiles, with real WebRTC between them and local
// Nostr / MQTT endpoints. Run after `npm run build -- --demo` (npm run test:browser does both).
//   node tests/browser/run.mjs [filter]
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { roomSecrets } from '../../dist/room/secrets.js';
import { build } from 'esbuild';
import { serve } from '../../scripts/serve.mjs';
import { launch } from './chromium.mjs';
import { startMqttBroker, startNostrRelay } from './servers.mjs';

const filter = process.argv[2] ?? '';
// HOSTLESS_LIVE=1: no local endpoints, the demos use the default public relays, brokers and signaling
const LIVE = process.env.HOSTLESS_LIVE === '1';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 10 }, () => CODE_ALPHABET[Math.floor(Math.random() * 32)]).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, fn, timeout = 30_000, every = 100) {
  if (LIVE) timeout *= 3;
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)?.slice(0, 300)})`);
}

const server = await serve(fileURLToPath(new URL('../../demo-dist', import.meta.url)), 0);
const base = `http://127.0.0.1:${server.address().port}`;
const relay = await startNostrRelay();
const signal = await startNostrRelay();
const broker = await startMqttBroker();
const browser = await launch();

// Track peer connections so a scenario can kill WebRTC mid-match.
const TRACK = `(() => {
  const Orig = window.RTCPeerConnection;
  if (!Orig) return;
  window.__pcs = [];
  window.__blockRtc = false;
  window.RTCPeerConnection = function (...a) {
    if (window.__blockRtc) throw new Error('blocked by test');
    const pc = new Orig(...a);
    window.__pcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = Orig.prototype;
})();`;

async function profile() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(TRACK);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
  return { ctx, page };
}

const q = (extra = '') =>
  LIVE ? `live=1${extra}` : `signal=${encodeURIComponent(signal.url)}&nostr=${encodeURIComponent(relay.url)}&mqtt=${encodeURIComponent(broker.url)}&storage=${encodeURIComponent(relay.url)}${extra}`;
const tttState = (page) => page.evaluate(() => window.__ttt ?? null);

async function playTtt(a, b, { stopBefore = 0, onMove } = {}) {
  for (let i = 0; i < 12; i++) {
    const [sa, sb] = [await tttState(a), await tttState(b)];
    if (!sa?.state || !sb?.state) {
      await sleep(200);
      continue;
    }
    if (sa.phase === 'finished' && sb.phase === 'finished') return;
    if (sa.history !== sb.history) {
      await sleep(150);
      continue;
    }
    const free = sa.state.board.map((c, k) => (c === null ? k : -1)).filter((k) => k >= 0);
    if (stopBefore && free.length <= stopBefore) return;
    const mover = sa.state.next === sa.mySeat ? a : b;
    await mover.click(`#board button[data-cell="${free[0]}"]`);
    await onMove?.(i);
    await until('the move to arrive', async () => {
      const [x, y] = [await tttState(a), await tttState(b)];
      return x.history === y.history && x.history > sa.history;
    });
  }
}

async function tttPair(extra = '') {
  const code = newCode();
  const A = await profile();
  const B = await profile();
  await A.page.goto(`${base}/tictactoe.html?role=host&${q(extra)}#room=${code}`);
  await B.page.goto(`${base}/tictactoe.html?autojoin=1&${q(extra)}#room=${code}`);
  await until('both players in the match', async () => (await tttState(A.page))?.phase === 'playing' && (await tttState(B.page))?.phase === 'playing');
  return { code, A, B };
}

const scenarios = {
  async 'demo regression: host invite stays pinned and usable when copying is denied'() {
    const { ctx, page } = await profile();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error('denied'); } } });
        document.execCommand = () => false;
      });
      await page.goto(`${base}/tictactoe.html?role=host&paths=broadcast#room=${newCode()}`);
      await page.waitForSelector('#game');
      await page.click('#invite');
      const fallback = page.locator('#game input[readonly]');
      assert.equal(await fallback.isVisible(), true);
      const invite = new URL(await fallback.inputValue());
      assert.equal(invite.href, page.url());
      assert.match(invite.hash, /^#room=[A-Z2-9]{10}&host=[a-f0-9]{16}$/);
      assert.equal(invite.searchParams.has('role'), false);
      assert.equal(invite.searchParams.get('paths'), 'broadcast');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  },

  async 'demo regression: cancelled or unrelated pointers do not paint'() {
    const { ctx, page } = await profile();
    try {
      await page.goto(`${base}/canvas.html?autojoin=1&paths=broadcast#room=${newCode()}`);
      const canvas = page.locator('#canvas');
      await canvas.waitFor();
      const box = await canvas.boundingBox();
      await page.mouse.move(box.x + 5, box.y + 5);
      await canvas.evaluate(el => el.addEventListener('pointerdown', e => { window.paintPointer = e.pointerId; }));
      await page.mouse.down();
      const id = await page.evaluate(() => window.paintPointer);
      await canvas.dispatchEvent('pointermove', { pointerId: id + 1, clientX: box.x + 50, clientY: box.y + 50 });
      await canvas.dispatchEvent('pointercancel', { pointerId: id });
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.up();
      assert.equal(await page.evaluate(() => window.__canvas.size), 1);
      await page.mouse.click(box.x + 100, box.y + 100);
      assert.equal(await page.evaluate(() => window.__canvas.size), 2);
      assert.ok(await canvas.getAttribute('aria-label'));
      assert.equal(await page.locator('.swatch[aria-pressed=true]').getAttribute('aria-label'), 'red');
    } finally {
      await ctx.close();
    }
  },

  async 'demo regression: blocked BroadcastChannel still allows durable single-tab clicks'() {
    const { ctx, page } = await profile();
    try {
      await page.addInitScript(() => {
        window.BroadcastChannel = class { constructor() { throw new DOMException('blocked', 'SecurityError'); } };
      });
      await page.goto(`${base}/clicker.html?${q()}`);
      assert.match(await page.textContent('#warning'), /one tab/);
      await page.click('#click');
      await page.waitForFunction(() => window.__clicker?.clicks === 1);
      await page.reload();
      await page.waitForFunction(() => window.__clicker?.clicks === 1);
    } finally {
      await ctx.close();
    }
  },

  async 'demo regression: denied locks and failed tab notifications do not break click commits'() {
    for (const blocked of ['locks', 'postMessage']) {
      const { ctx, page } = await profile();
      try {
        await page.addInitScript((blocked) => {
          const deny = () => { throw new DOMException('blocked', 'SecurityError'); };
          if (blocked === 'locks') Object.defineProperty(navigator, 'locks', { get: deny });
          else BroadcastChannel.prototype.postMessage = deny;
        }, blocked);
        await page.goto(`${base}/clicker.html?${q()}`);
        await page.waitForFunction(() => window.__clicker !== undefined, null, { timeout: 3000 });
        assert.match(await page.textContent('#warning'), /one tab/);
        await page.click('#click');
        await page.waitForFunction(() => window.__clicker?.clicks === 1);
        assert.equal(await page.textContent('#error'), '');
      } finally {
        await ctx.close();
      }
    }
  },

  async 'demo regression: malformed clicker ledger fails before migration and can be repaired'() {
    const { ctx, page } = await profile();
    const key = 'hostless-demo-clicker:save';
    try {
      await page.goto(`${base}/index.html`);
      await page.evaluate(k => localStorage.setItem(k, '{"ledger":null}'), key);
      await page.goto(`${base}/clicker.html?${q()}`);
      await page.getByText('Could not load progress.', { exact: false }).waitFor({ timeout: 3000 });
      assert.ok(await page.isDisabled('#click'));
      await page.evaluate(k => localStorage.setItem(k, '{"ledger":{"repaired":{"clicks":7}}}'), key);
      await page.reload();
      await page.waitForFunction(() => window.__clicker?.clicks === 7);
    } finally {
      await ctx.close();
    }
  },

  async 'demo regression: unavailable IndexedDB does not leave world totals loading forever'() {
    const { ctx, page } = await profile();
    try {
      await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
      await page.goto(`${base}/clicker.html?storage=${encodeURIComponent(signal.url)}`);
      await page.getByText('Could not load progress.', { exact: false }).waitFor();
      assert.ok(await page.isDisabled('#click'));
      await page.getByText('0 browsers clicked 0 times in total.').waitFor({ timeout: 3000 });
    } finally {
      await ctx.close();
    }
  },

  async 'a bundled bare import of hostless/ui/register registers all four elements'() {
    const { outputFiles } = await build({
      stdin: { contents: "import 'hostless/ui/register';", resolveDir: process.cwd() },
      bundle: true, minify: true, write: false,
    });
    const { ctx, page } = await profile();
    try {
      await page.addScriptTag({ content: outputFiles[0].text });
      for (const tag of ['lobby', 'link', 'sync', 'netcheck']) {
        assert.ok(await page.evaluate((name) => !!customElements.get(name), `hostless-${tag}`));
      }
    } finally {
      await ctx.close();
    }
  },

  async 'current demo pages do not load stale assets from a previous design'() {
    const { ctx, page } = await profile();
    await page.setViewportSize({ width: 900, height: 700 });
    try {
      // Simulate a cache that still serves the previous deployment at its unversioned URLs.
      await page.route(`${base}/style.css`, (route) => route.fulfill({ contentType: 'text/css', body: 'body, main { margin: 0; }' }));
      await page.route(/\/(tictactoe|canvas|clicker|netcheck)\.js$/, (route) => route.fulfill({
        contentType: 'text/javascript',
        body: `document.body.insertAdjacentHTML('afterbegin', '<header class="topbar"><img src="logo.svg" alt=""><nav>Old demo navigation</nav></header>');
               document.body.insertAdjacentHTML('beforeend', '<footer class="foot">Static pages · no server · MIT</footer>');`,
      }));
      for (const [path, widget] of [
        ['tictactoe.html', 'hostless-lobby'], ['canvas.html', 'hostless-lobby'],
        ['clicker.html', 'hostless-sync'], ['netcheck.html', 'hostless-netcheck'], ['index.html', null],
      ]) {
        await page.goto(`${base}/${path}?${q()}`);
        assert.equal(await page.locator('.topbar, .foot').count(), 0, `${path}: old navigation or footer was loaded`);
        const maxWidth = await page.locator('main').evaluate((el) => getComputedStyle(el).maxWidth);
        assert.equal(maxWidth, '560px', `${path}: current centering stylesheet was not loaded`);
        if (widget) assert.ok(await page.locator(`${widget}:defined`).count(), `${path}: current entry script did not run`);
      }
    } finally {
      await ctx.close();
    }
  },

  async 'lobby and sync inputs keep focus while correcting an invalid value'() {
    const { ctx, page } = await profile();
    try {
      for (const [demo, action] of [['tictactoe', '[data-mode="join"]'], ['clicker', '[data-action="enter-key"]']]) {
        await page.goto(`${base}/${demo}.html?${q()}`);
        await page.click(action);
        const input = page.locator('form input');
        await input.fill('!');
        await input.press('Enter');
        assert.equal(await input.getAttribute('aria-invalid'), 'true');
        await page.keyboard.press('Backspace');
        await page.keyboard.type('ABCDE');
        assert.equal(await input.inputValue(), 'ABCDE');
        assert.equal(await input.getAttribute('aria-invalid'), 'false');
      }
    } finally {
      await ctx.close();
    }
  },

  async 'joining a named invite keeps its host in the URL, including pasted links'() {
    const { ctx, page } = await profile();
    try {
      const url = `${base}/tictactoe.html?${q('&paths=broadcast')}`;
      for (const paste of [false, true]) {
        const fragment = `#room=${newCode()}&host=1234abcd5678abcd`;
        await page.goto(paste ? `${url}&paste=1` : url + fragment);
        if (paste) {
          await page.click('[data-mode="join"]');
          await page.fill('form input', url + fragment);
        }
        await page.click('form button[type="submit"]');
        await page.waitForSelector('#game');
        assert.equal(new URL(page.url()).hash, fragment);
      }
    } finally {
      await ctx.close();
    }
  },

  async 'a busy seat leaves the lobby usable and retry opens it after the first tab closes'() {
    for (const [demo, panel] of [['tictactoe', '#game'], ['canvas', '#paint']]) {
      const { ctx, page } = await profile();
      try {
        const url = `${base}/${demo}.html?autojoin=1&paths=broadcast#room=${newCode()}`;
        await page.goto(url);
        await page.waitForSelector(panel);
        const other = await ctx.newPage();
        const errors = [];
        other.on('pageerror', (e) => errors.push(e.message));
        await other.goto(url);
        await other.waitForSelector('#retry');
        assert.match(await other.textContent('#error'), /another tab/);
        assert.ok(await other.isHidden(panel));
        assert.ok(await other.isVisible('#lobby'));
        await page.close();
        await other.click('#retry');
        await other.waitForSelector(panel);
        assert.equal(await other.textContent('#error'), '');
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    }
  },

  async 'tic-tac-toe opens with blocked storage and reports room setup failure'() {
    const { ctx, page } = await profile();
    try {
      await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
      });
      await page.goto(`${base}/tictactoe.html?paths=broadcast`);
      await page.click('[data-action="create"]');
      await page.waitForSelector('#game');
      assert.equal((await tttState(page)).phase, 'lobby');
      assert.match(await page.textContent('#game'), /cannot resume/i);
      await page.goto(`${base}/tictactoe.html?paths=`);
      await page.click('[data-action="create"]');
      await page.waitForSelector('#retry');
      assert.match(await page.textContent('#error'), /Could not open/);
      assert.ok(await page.isHidden('#game'));
    } finally {
      await ctx.close();
    }
  },

  async 'failed storage writes reject moves and strokes visibly, and a retry works'() {
    const { A, B } = await tttPair('&paths=nostr');
    try {
      const state = await tttState(A.page);
      const page = state.mySeat === state.state.next ? A.page : B.page;
      for (const [target, count] of [
        ['#board button[data-cell="0"]', () => page.evaluate(() => window.__ttt.history)],
        ['#canvas', () => page.evaluate(() => window.__canvas.size)],
      ]) {
        if (target === '#canvas') await page.goto(`${base}/canvas.html?autojoin=1&paths=broadcast#room=${newCode()}`);
        await page.waitForSelector(target);
        await page.evaluate(() => {
          window.restoreWrites = Storage.prototype.setItem;
          Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
        });
        await page.click(target);
        assert.match(await page.textContent('#error'), /not saved.*storage/);
        assert.equal(await count(), 0);
        await page.evaluate(() => { Storage.prototype.setItem = window.restoreWrites; });
        await page.click(target);
        assert.equal(await count(), 1);
        if (target !== '#canvas') assert.match(await page.getAttribute(target, 'aria-label'), /cell 1: [XO]/);
        assert.equal(await page.textContent('#error'), '');
      }
    } finally {
      await A.ctx.close();
      await B.ctx.close();
    }
  },

  async 'tic-tac-toe over a direct WebRTC channel'() {
    const { A, B } = await tttPair();
    await until('a direct route', async () => (await tttState(A.page)).route === 'direct' && (await tttState(B.page)).route === 'direct', 30_000);
    await playTtt(A.page, B.page);
    const [a, b] = [await tttState(A.page), await tttState(B.page)];
    assert.equal(a.phase, 'finished');
    assert.deepEqual(a.state, b.state);
    await A.ctx.close();
    await B.ctx.close();
  },

  async 'tic-tac-toe over Nostr relays only'() {
    const { A, B } = await tttPair('&paths=nostr');
    assert.equal((await tttState(A.page)).route, 'relay');
    await playTtt(A.page, B.page);
    assert.deepEqual((await tttState(A.page)).state, (await tttState(B.page)).state);
    await A.ctx.close();
    await B.ctx.close();
  },

  async 'tic-tac-toe over MQTT only'() {
    const { A, B } = await tttPair('&paths=mqtt');
    await playTtt(A.page, B.page);
    assert.equal((await tttState(A.page)).phase, 'finished');
    assert.deepEqual((await tttState(A.page)).state, (await tttState(B.page)).state);
    await A.ctx.close();
    await B.ctx.close();
  },

  async 'WebRTC dies mid-match: the same match continues over the relays'() {
    const { A, B } = await tttPair('&paths=direct,nostr');
    await until('a direct route', async () => (await tttState(A.page)).route === 'direct', 30_000);
    await playTtt(A.page, B.page, {
      onMove: async (i) => {
        if (i !== 1) return;
        for (const p of [A.page, B.page])
          await p.evaluate(() => {
            window.__blockRtc = true;
            for (const pc of window.__pcs) pc.close();
          });
        await until('the relay route', async () => (await tttState(A.page)).route === 'relay', 20_000);
      },
    });
    const [a, b] = [await tttState(A.page), await tttState(B.page)];
    assert.equal(a.phase, 'finished');
    assert.equal(a.route, 'relay');
    assert.deepEqual(a.state, b.state);
    await A.ctx.close();
    await B.ctx.close();
  },

  async 'a reload mid-match resumes the same match'() {
    const { code, A, B } = await tttPair('&paths=nostr');
    await playTtt(A.page, B.page, { stopBefore: 6 });
    const before = await tttState(B.page);
    await B.page.reload();
    await until('the guest back in its match', async () => {
      const s = await tttState(B.page);
      return s?.matchId === before.matchId && s.history === before.history && s.phase === 'playing';
    });
    await A.page.reload();
    await until('the host back in its match', async () => (await tttState(A.page))?.matchId === before.matchId);
    await playTtt(A.page, B.page);
    assert.deepEqual((await tttState(A.page)).state, (await tttState(B.page)).state);
    assert.equal((await tttState(A.page)).phase, 'finished');
    void code;
    await A.ctx.close();
    await B.ctx.close();
  },

  async 'a player who comes back after the winner left gets the result from the mailbox'() {
    const { code, A, B } = await tttPair('&paths=nostr');
    // first-free play: the opener wins with its 4th mark (cell 6) — stop one move before that
    await playTtt(A.page, B.page, { stopBefore: 3 });
    const s = await tttState(A.page);
    assert.equal(s.phase, 'playing');
    const [winner, leaver, leaverUrl] = s.state.next === s.mySeat ? [A, B, `?${q('&paths=nostr')}`] : [B, A, `?role=host&${q('&paths=nostr')}`];
    // the other player closes the game; the winner makes the last move, then leaves too
    await leaver.page.close();
    await winner.page.click('#board button[data-cell="6"]');
    await until('the winner finished', async () => (await tttState(winner.page)).phase === 'finished');
    if (!LIVE) {
      // Earlier scenarios also leave finals on this relay. Closing on an unrelated event can
      // terminate the winner's WebSocket before the current match has even been published.
      const { topic } = await roomSecrets('hostless-demo-ttt', code);
      await until('the final for this match to be stored', () => relay.relay.stored.some((e) => {
        if (e.kind !== 30078) return false;
        const tag = createHash('sha256').update(`hostless/1/mailbox|${topic}|${e.pubkey}|${s.matchId}`).digest('hex');
        return e.tags.some(([name, value]) => name === 'd' && value === tag);
      }), 30_000);
    } else await sleep(15_000);
    await winner.ctx.close();
    // the other player comes back: nobody is online, the result comes from the relays
    const page = await leaver.ctx.newPage();
    await page.goto(`${base}/tictactoe.html${leaverUrl}#room=${code}`);
    await until('the result from the mailbox', async () => (await tttState(page))?.phase === 'finished', 90_000, 500);
    assert.equal((await tttState(page)).history, 7);
    await leaver.ctx.close();
  },

  async 'co-op canvas converges for concurrent painters'() {
    const code = newCode();
    const A = await profile();
    const B = await profile();
    for (const P of [A, B]) await P.page.goto(`${base}/canvas.html?autojoin=1&${q('&paths=direct,nostr')}#room=${code}`);
    await until('painters see each other', async () => (await A.page.evaluate(() => window.__canvas?.peers)) === 1 && (await B.page.evaluate(() => window.__canvas?.peers)) === 1);
    await Promise.all([
      A.page.evaluate(() => {
        for (let i = 0; i < 40; i++) window.__paint(i % 32, 3, i % 7);
      }),
      B.page.evaluate(() => {
        for (let i = 0; i < 40; i++) window.__paint(i % 32, 3, (i + 3) % 7);
      }),
    ]);
    await until('both canvases hold 80 strokes', async () => (await A.page.evaluate(() => window.__canvas.size)) === 80 && (await B.page.evaluate(() => window.__canvas.size)) === 80);
    assert.deepEqual(await A.page.evaluate(() => window.__canvas.pixels), await B.page.evaluate(() => window.__canvas.pixels));
    await A.ctx.close();
    await B.ctx.close();
  },

  async 'clicker serializes concurrent clicks from two tabs and refreshes both'() {
    const { ctx, page } = await profile();
    try {
      const other = await ctx.newPage();
      const url = `${base}/clicker.html?${q()}`;
      await Promise.all([page.goto(url), other.goto(url)]);
      await Promise.all([page.click('#click'), other.click('#click')]);
      await until('two clicks in both tabs', async () => (await page.textContent('#count')) === '2' && (await other.textContent('#count')) === '2');
      await page.reload();
      await page.waitForFunction(() => window.__clicker !== undefined);
      assert.equal(await page.textContent('#count'), '2');
      await other.close();
      await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
      await page.reload();
      assert.match(await page.textContent('#warning'), /one tab/);
      await page.click('#click');
      // IndexedDB commits asynchronously even without Web Locks. Check both UI and durability.
      await page.waitForFunction(() => window.__clicker?.clicks === 3);
      assert.equal(await page.textContent('#count'), '3');
      await page.reload();
      await page.waitForFunction(() => window.__clicker !== undefined);
      assert.equal(await page.textContent('#count'), '3');
    } finally {
      await ctx.close();
    }
  },

  async 'clicker survives stale localStorage snapshots across lock handoffs'() {
    const { ctx, page } = await profile();
    try {
      // Chromium can grant the next Web Lock before a renderer sees another tab's setItem.
      await ctx.addInitScript(() => {
        const get = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (key === 'hostless-demo-clicker:save' && window.stale) return null;
          return get.call(this, key);
        };
      });
      const other = await ctx.newPage();
      const url = `${base}/clicker.html?${q()}`;
      await Promise.all([page.goto(url), other.goto(url)]);
      await page.click('#click');
      await page.getByText('1', { exact: true }).waitFor();
      await other.evaluate(() => { window.stale = true; });
      await other.click('#click');
      await other.waitForFunction(() => window.__clicker?.clicks === 2);
      await other.evaluate(() => { window.stale = false; });
      await other.reload();
      await other.waitForFunction(() => window.__clicker !== undefined);
      assert.equal(await other.textContent('#count'), '2');
    } finally {
      await ctx.close();
    }
  },

  async 'clicker imports the original save once and preserves later progress'() {
    const { ctx, page } = await profile();
    try {
      await page.addInitScript(() => {
        localStorage.setItem('hostless-demo-clicker:save', JSON.stringify({ ledger: { original: { clicks: 41 } } }));
      });
      await page.goto(`${base}/clicker.html?${q()}`);
      await page.waitForFunction(() => window.__clicker !== undefined);
      assert.equal(await page.textContent('#count'), '41');
      await page.click('#click');
      await page.waitForFunction(() => window.__clicker?.clicks === 42);
      await page.reload();
      await page.waitForFunction(() => window.__clicker !== undefined);
      assert.equal(await page.textContent('#count'), '42');
    } finally {
      await ctx.close();
    }
  },

  async 'clicker distinguishes empty statistics from unreachable relays'() {
    const { ctx, page } = await profile();
    try {
      await page.goto(`${base}/clicker.html?storage=${encodeURIComponent(signal.url)}`);
      await page.getByText('0 browsers clicked 0 times in total.').waitFor();
      await page.goto(`${base}/clicker.html?storage=ws://127.0.0.1:1`);
      await page.getByText('The relays could not be reached.').waitFor();
    } finally {
      await ctx.close();
    }
  },

  async 'clicker progress syncs between two devices'() {
    const A = await profile();
    const B = await profile();
    const url = `${base}/clicker.html?${q()}`;
    await A.page.goto(url);
    await B.page.goto(url);
    for (let i = 0; i < 3; i++) await A.page.click('#click');
    for (let i = 0; i < 2; i++) await B.page.click('#click');
    await A.page.waitForFunction(() => window.__clicker?.clicks === 3);
    await B.page.waitForFunction(() => window.__clicker?.clicks === 2);
    const key = await A.page.evaluate(async () => {
      const el = document.querySelector('#sync');
      const k = el.sync.constructor.newKey();
      await el.sync.link(k);
      return k;
    });
    await B.page.evaluate(async (k) => {
      await document.querySelector('#sync').sync.link(k);
    }, key);
    await A.page.evaluate(() => document.querySelector('#sync').sync.syncNow());
    await until('both show 5', async () => (await A.page.evaluate(() => window.__clicker.clicks)) === 5 && (await B.page.evaluate(() => window.__clicker.clicks)) === 5);
    await A.ctx.close();
    await B.ctx.close();
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(scenarios)) {
  if (filter && !name.includes(filter)) continue;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`✓ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}\n  ${e.stack ?? e}`);
  }
}
await browser.close();
await Promise.all([relay.close(), signal.close(), broker.close()]);
server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
