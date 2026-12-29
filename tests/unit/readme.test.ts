import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { APP, CODE, collect, world } from '../helpers.js';
import * as hostless from '../../src/index.js';
import { FakeNostrNetwork, MemoryLocks, MemoryStorage } from '../../src/testing/index.js';
import { TurnMatch, type TurnEngine } from '../../src/sessions/turn-match.js';

// The tic-tac-toe engine shown in README.md must actually work.
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const source = readme.match(/const ticTacToe = (\{[\s\S]*?\n\});/)![1];
const engine = new Function(`return (${source});`)() as TurnEngine<{ board: (number | null)[]; next: number; winner: number | null }, number>;

describe('README example', () => {
  for (const file of ['README.md', 'README.ru.md']) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const snippets = [...text.matchAll(/```js\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    // Run the published JS, substituting only the module source and browser/test dependencies.
    function run(marker: string, result: string, globals: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
      const snippet = snippets.find((s) => s.includes(marker))!;
      const js = snippet.replace(/^import (\{.*\}) from 'hostless';/, 'const $1 = api;');
      const execute = new Function('api', ...Object.keys(globals), `return (async () => { ${js}\nreturn ${result}; })()`);
      return execute({ ...hostless, ...overrides }, ...Object.values(globals));
    }

    it(`${file}: resumes the host, pins the guest and stops on a draw`, async () => {
      const location = { href: 'https://test.example/' };
      const history = { replaceState: (_state: unknown, _title: string, url: string) => { location.href = url; } };
      const storage = new MemoryStorage();
      const locks = new MemoryLocks();
      const seat = await hostless.openSeat({ app: 'my-tic-tac-toe', room: CODE, role: 'host', storage, locks });
      const host = seat!.peerId;
      await seat!.release();
      const calls: unknown[] = [];
      const alert = vi.fn();
      const room = await world().join({ identity: seat!.identity });
      const start = (store: MemoryStorage) => run('const ticTacToe', 'ticTacToe', {
        location, history, alert, board: {}, render() {}, console: { log() {} },
      }, {
        newRoomCode: () => CODE,
        savedRole: (app: string, code: string, options: hostless.SavedRoleOptions) => hostless.savedRole(app, code, { ...options, storage: store }),
        inviteLink: (code: string, opts: object) => hostless.inviteLink(code, { base: location.href, ...opts }),
        createTurnMatch: async (o: unknown) => {
          calls.push(o);
          return { room, on() {}, ready() {}, phase: 'lobby' };
        },
      });
      const example = await start(new MemoryStorage());
      expect(hostless.parseRoomCode(location.href)).toBe(CODE);
      expect(hostless.parseHostHint(location.href)).toBe(host.slice(0, 16));
      room.events.emit('incompatible', { peer: host, ours: APP, theirs: { ...APP, protocol: 2 } });
      expect(alert).toHaveBeenCalledOnce();
      await start(storage);
      const guest = new MemoryStorage();
      await start(guest);
      const saved = await hostless.openSeat({ app: 'my-tic-tac-toe', room: CODE, role: 'guest', storage: guest, locks });
      await saved!.release();
      await start(guest);
      const other = host.startsWith('a') ? 'b'.repeat(16) : 'a'.repeat(16);
      location.href = hostless.inviteLink(CODE, { base: location.href, host: other });
      await start(storage);
      expect(calls).toMatchObject([{ role: 'host', code: CODE }, { role: 'host', code: CODE },
        { role: 'guest', code: CODE, host: host.slice(0, 16) }, { role: 'guest', code: CODE, host: host.slice(0, 16) },
        { role: 'guest', code: CODE, host: other }]);
      expect(example.turn({ board: [0,1,0,0,1,1,1,0,0], next: 1, winner: null })).toBeNull();
    });

    it(`${file}: local tabs use distinct seats, only BroadcastChannel and no mailbox`, async () => {
      const { clock, run: advance } = world();
      const createTurnMatch = (opts: hostless.TurnMatchSetup<unknown, unknown, unknown>) => {
        expect(opts).toMatchObject({ paths: ['broadcast'], mailbox: false });
        return hostless.createTurnMatch({ ...opts, persist: false, leaveOnPageHide: false, clock });
      };
      const open = (joining: string | null) => run("paths: ['broadcast']", 'match', {
        createTurnMatch, app: APP, code: CODE, joining, host: null, ticTacToe: engine,
      });
      const host = await open(null);
      const guest = await open(CODE);
      expect(host.isHost).toBe(true);
      expect(guest.isHost).toBe(false);
      expect(host.room.pathInfo()).toMatchObject([{ kind: 'broadcast' }]);
      await Promise.all([host.close(), guest.close(), advance(500)]);
    });

    it(`${file}: redraws local and concurrent strokes in shared order`, async () => {
      const w = world();
      const createReplica = (opts: hostless.ReplicaSetup<unknown>) => hostless.createReplica({
        ...opts, paths: [w.net.path('direct')], clock: w.clock, leaveOnPageHide: false, persist: false,
      });
      async function paint() {
        const strokes: string[] = [];
        const ctx = { fillStyle: '', clearRect() { strokes.length = 0; }, fillRect() { strokes.push(this.fillStyle); } };
        const canvas: hostless.Replica<{ x: number; y: number; color: string }> =
          await run('const canvas', 'canvas', { code: CODE, ctx }, { createReplica });
        expect(strokes).toEqual(['red']);
        return { canvas, strokes };
      }
      const a = await paint();
      const b = await paint();
      await w.run(1000);
      expect(a.canvas.push({ x: 3, y: 7, color: 'blue' })).not.toBeNull();
      expect(b.canvas.push({ x: 3, y: 7, color: 'red' })).not.toBeNull();
      expect(b.canvas.push({ x: 32, y: 7, color: 'red' })).toBeNull();
      await w.run(1000);
      const expected = a.canvas.ordered().map(({ op }) => op.color);
      expect(expected).toHaveLength(4);
      expect(a.strokes).toEqual(expected);
      expect(b.strokes).toEqual(expected);
    });

    it(`${file}: waits for chat peers, checks receipts and reports a timeout without cancelling delivery`, async () => {
      const w = world({ media: { direct: { direct: true } } });
      const a = await w.join({ link: { maxQueued: 2 } });
      const warn = vi.fn();
      const log = vi.fn();
      const send = () => run('const chat', '{ receipt, stats }', {
        app: APP, code: CODE, console: { warn, log },
      }, { joinRoom: async () => a });
      const first = send();
      await w.run(100);
      const b = await w.join();
      const messages = collect(b, 'chat');
      await w.run(1000);
      expect(await first).toMatchObject({ receipt: 'acked', stats: { queued: 0, sentMessages: 2 } });
      expect(messages).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(0, 0);
      w.net.partition('direct', a.peerId, b.peerId);
      const second = send();
      await w.run(3100);
      expect(await second).toMatchObject({ receipt: 'timeout', stats: { queued: 2 } });
      expect(warn).toHaveBeenCalledWith(expect.any(String), 'timeout');
      // Both messages are still in the queue after the timeout, so even the broadcast count is zero.
      warn.mockClear();
      expect(await send()).toMatchObject({ receipt: 'refused', stats: { queued: 2 } });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.any(String), 'refused');
      expect(messages).toHaveLength(2);
      w.net.partition('direct', a.peerId, b.peerId, false);
      await w.run(5000);
      expect(messages).toHaveLength(4);
      expect(messages.slice(2)).toEqual(messages.slice(0, 2));
    });

    it(`${file}: syncs the ledger through a fake relay`, async () => {
      const { clock } = world();
      const net = new FakeNostrNetwork(clock);
      net.add('wss://sync.test');
      const storage = new MemoryStorage();
      const save = { xp: {} };
      const pending = run('const sync', 'sync', { save, persist(next: object) { Object.assign(save, next); } }, {
        deviceId: (app: string) => hostless.deviceId(app, storage),
        createDeviceSync: (opts: hostless.DeviceSyncOptions<typeof save>) => hostless.createDeviceSync({
          ...opts, clock, keyStorage: storage, ws: net.ws, relays: net.urls,
        }),
      });
      await clock.advanceAsync(200);
      expect((await pending).status.state).toBe('ok');
      expect(hostless.ledger.total(save.xp)).toEqual({ xp: 120 });
    });
  }

  it('plays a full game through TurnMatch', async () => {
    const w = world();
    const a = new TurnMatch({ room: await w.join(), engine, role: 'host', clock: w.clock });
    const b = new TurnMatch({ room: await w.join(), engine, role: 'guest', clock: w.clock });
    await w.run(2000);
    a.ready({ name: 'Ann' });
    b.ready({ name: 'Bob' });
    await w.run(1000);
    expect(a.phase).toBe('playing');
    expect(a.move(a.myTurn ? 9 : 0)).toBe(false);
    for (let i = 0; i < 9 && a.phase === 'playing'; i++) {
      const m = a.myTurn ? a : b;
      expect(m.move(m.state!.board.indexOf(null))).toBe(true);
      await w.run(300);
    }
    expect(a.phase).toBe('finished');
    expect(b.result).toEqual(a.result);
  });
});
