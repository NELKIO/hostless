import { createTurnMatch, defaultStorage, inviteLink, parseHostHint, parseRoomCode, savedRole, SafeStore, type TurnEngine, type TurnMatch, type Hosted } from '../src/index.js';
import { copyText } from '../src/ui/base.js';
import { defineHostlessElements } from '../src/ui/index.js';
import { $, connectOptions, expose, storageRelays, useLobby } from './common.js';

defineHostlessElements();

interface Ttt {
  board: (number | null)[];
  next: number;
  winner: number | null;
  draw: boolean;
  names: string[];
}

const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

/** Four pure game rules plus validation of lineups and moves. */
const ticTacToe: TurnEngine<Ttt, number, { name: string }> = {
  validateLineup: (l) => typeof (l as { name?: unknown })?.name === 'string',
  validateMove: (m) => Number.isInteger(m) && (m as number) >= 0 && (m as number) < 9,
  setup: (lineups, { seed }) => ({ board: Array(9).fill(null), next: parseInt(seed.slice(0, 2), 16) % 2, winner: null, draw: false, names: lineups.map((l) => l.name.slice(0, 20)) }),
  turn: (s) => (s.winner !== null || s.draw ? null : s.next),
  apply: (s, seat, cell) => {
    if (s.board[cell] !== null || seat !== s.next) return null;
    const board = s.board.slice();
    board[cell] = seat;
    const winner = LINES.some((l) => l.every((i) => board[i] === seat)) ? seat : null;
    return { ...s, board, next: 1 - seat, winner, draw: winner === null && board.every((c) => c !== null) };
  },
  result: (s) => (s.winner !== null ? { winner: s.winner } : s.draw ? { winner: null, draw: true } : null),
};

const APP = { id: 'hostless-demo-ttt', protocol: 1 };
const store = new SafeStore(defaultStorage());
const name = store.get('demo:name') || `Player ${Math.floor(Math.random() * 900 + 100)}`;
store.set('demo:name', name);

let match: Hosted<TurnMatch<Ttt, number, { name: string }>> | null = null;

const board = $('#board');
for (let i = 0; i < 9; i++) {
  const b = document.createElement('button');
  b.dataset.cell = String(i);
  b.addEventListener('click', () => {
    const error = $('#error');
    error.textContent = '';
    if (!match?.move(i) && !error.textContent) error.textContent = 'Move rejected. Check whose turn it is.';
  });
  board.append(b);
}

function render() {
  if (!match) return;
  const s = match.state;
  const mine = match.mySeat;
  const marks = ['✕', '◯'];
  [...board.children].forEach((el, i) => {
    const b = el as HTMLButtonElement;
    const v = s?.board[i] ?? null;
    b.textContent = v === null ? '' : marks[v];
    b.setAttribute('aria-label', `cell ${i + 1}: ${v === null ? 'empty' : v === 0 ? 'X' : 'O'}`);
    b.disabled = !match!.myTurn || v !== null;
  });
  $('#players').textContent = s ? `${marks[0]} ${s.names[0]} vs ${marks[1]} ${s.names[1]}` : `Room ${match.room.code}`;
  const st = $('#status');
  const phase = match.phase;
  if (phase === 'lobby') st.textContent = match.room.getPeers().length ? 'Starting…' : 'Waiting for the other player — send them the link.';
  else if (phase === 'stopped') st.textContent = `Match stopped (${match.stopReason}).`;
  else if (phase === 'finished') {
    const r = match.result!;
    st.textContent = r.draw ? 'Draw.' : r.winner === mine ? 'You won! 🎉' : 'You lost.';
  } else {
    const other = match.seatStatus(1 - (mine ?? 0));
    st.textContent = match.myTurn ? 'Your move.' : other === 'online' ? 'Their move…' : `Their move… (opponent ${other})`;
  }
  $('#again').hidden = phase !== 'finished' && phase !== 'stopped';
  expose('__ttt', { phase, state: s, mySeat: mine, history: match.history.length, matchId: match.matchId, route: match.room.getPeers()[0]?.route ?? null, result: match.result });
}

const start = useLobby('#game', async ({ code, role: requested, link }) => {
  const role = savedRole(APP.id, code, { host: parseHostHint(link) }) ?? requested;
  // Pin both guest admission and recovery of our own host identity.
  match = await createTurnMatch({ app: APP, code, role, engine: ticTacToe, meta: { name }, host: parseHostHint(link), mailboxRelays: storageRelays(), ...connectOptions() });
  if (!match.seat?.persistent) {
    $('#warning').textContent = 'This browser cannot resume the match after a reload. Keep this tab open.';
    $('#warning').hidden = false;
  }
  if (role === 'host') {
    // Never pass the local role override to the invited player.
    const base = new URL(location.href);
    base.searchParams.delete('role');
    const link = inviteLink(code, { base: base.href, host: match.room.peerId });
    history.replaceState(history.state, '', link);
    const field = $('#invite-link') as HTMLInputElement;
    field.value = link;
    const button = $('#invite');
    button.hidden = false;
    button.addEventListener('click', async () => {
      const copied = await copyText(link);
      field.hidden = copied;
      button.textContent = copied ? 'Copied ✓' : 'Select and copy the link above';
      if (!copied) field.select();
    });
  }
  $('#link').hidden = false;
  ($('#link') as HTMLElement & { room: unknown }).room = match.room;
  match.on('storage-error', () => {
    $('#error').textContent = 'Move not saved. Check browser storage and try again.';
  });
  match.on('change', render);
  match.room.on('peer-join', render);
  match.room.on('route', render);
  match.on('result', () => match!.settle());
  if (match.phase === 'lobby') match.ready({ name });
  render();
});

$('#leave').addEventListener('click', async () => {
  await match?.close();
  location.href = location.pathname;
});
$('#again').addEventListener('click', () => {
  location.href = location.pathname;
});

const params = new URLSearchParams(location.search);
const fromLink = parseRoomCode(location.href);
const forced = params.get('role') === 'host' ? 'host' : params.get('autojoin') === '1' ? 'guest' : null;
if (fromLink && (savedRole(APP.id, fromLink, { host: parseHostHint(location.href) }) || forced)) void start({ code: fromLink, role: forced ?? 'guest', link: location.href });
