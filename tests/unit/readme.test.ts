import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CODE, world } from '../helpers.js';
import { inviteLink, parseRoomCode, parseHostHint } from '../../src/code.js';
import { TurnMatch, type TurnEngine } from '../../src/sessions/turn-match.js';

// The tic-tac-toe engine shown in README.md must actually work.
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const source = readme.match(/const ticTacToe = (\{[\s\S]*?\n\});/)![1];
const engine = new Function(`return (${source});`)() as TurnEngine<{ board: (number | null)[]; next: number; winner: number | null }, number>;

describe('README example', () => {
  for (const file of ['README.md', 'README.ru.md']) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const code = text.match(/const ticTacToe = [\s\S]*?match\.ready\(.*?\);/)![0];
    it(`${file}: resumes the host, pins the guest and stops on a draw`, async () => {
      const run = new Function('location', 'history', 'listSeats', 'newRoomCode', 'parseRoomCode', 'parseHostHint', 'inviteLink', 'createTurnMatch', 'console',
        `return (async () => { ${code}\nreturn ticTacToe; })()`);
      const location = { href: 'https://test.example/' };
      const history = { replaceState: (_state: unknown, _title: string, url: string) => { location.href = url; } };
      const host = '1234567890abcdef'.repeat(4);
      const calls: unknown[] = [];
      const open = async (o: unknown) => { calls.push(o); return { room: { peerId: host }, ready() {}, phase: 'lobby' }; };
      const start = (role?: string) => run(location, history, () => role ? [{ room: CODE, role }] : [], () => CODE,
        parseRoomCode, parseHostHint, (code: string, opts: object) => inviteLink(code, { base: location.href, ...opts }), open, { log() {} });
      const example = await start();
      expect(parseRoomCode(location.href)).toBe(CODE);
      await start('host');
      location.href = inviteLink(CODE, { base: location.href, host });
      await start();
      await start('guest');
      expect(calls).toMatchObject([{ role: 'host', code: CODE }, { role: 'host', code: CODE },
        { role: 'guest', code: CODE, host: host.slice(0, 16) }, { role: 'guest', code: CODE, host: host.slice(0, 16) }]);
      expect(example.turn({ board: [0,1,0,0,1,1,1,0,0], next: 1, winner: null })).toBeNull();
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
