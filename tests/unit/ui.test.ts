// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ALPHABET, newSyncKey, parseHostHint, parseRoomCode, parseSyncKey } from '../../src/code.js';
import type { NetworkReport } from '../../src/diag/check.js';
import type { PeerInfo, Room, RoomEvents, RoomStatus } from '../../src/room/room.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { DeviceSync, type DeviceSyncEvents, type SyncStatus } from '../../src/sync/device-sync.js';
import { Emitter } from '../../src/util/emitter.js';
import {
  HostlessLink,
  HostlessLobby,
  HostlessNetcheck,
  HostlessSync,
  defineHostlessElements,
  resolveLang,
  type HostlessRoomDetail,
  type RoomLike,
  type SyncLike,
} from '../../src/ui/index.js';

// the real classes fit the structural types the elements accept
const roomFits: RoomLike = null as unknown as Room;
const syncFits: SyncLike = null as unknown as DeviceSync<unknown>;
void roomFits;
void syncFits;

const CODE_RE = new RegExp(`^[${ALPHABET}]{10}$`);

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const flush = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

function q<T extends Element = HTMLElement>(host: Element, selector: string): T | null {
  return host.shadowRoot!.querySelector<T>(selector);
}
function qa(host: Element, selector: string): Element[] {
  return [...host.shadowRoot!.querySelectorAll(selector)];
}
function must<T extends Element = HTMLElement>(host: Element, selector: string): T {
  const found = q<T>(host, selector);
  if (!found) throw new Error(`no ${selector} in <${host.localName}>: ${host.shadowRoot!.textContent}`);
  return found;
}
const text = (host: Element) => host.shadowRoot!.textContent ?? '';

function peer(id: string, over: Partial<PeerInfo> = {}): PeerInfo {
  return {
    id,
    meta: {},
    app: { id: 'test', protocol: 1 },
    state: 'connected',
    route: 'direct',
    rtt: 20,
    paths: ['direct'],
    joinedAt: 0,
    ...over,
  } as PeerInfo;
}

class FakeRoom implements RoomLike {
  readonly events = new Emitter<RoomEvents>();
  readonly peers = new Map<string, PeerInfo>();
  status: RoomStatus = 'online';
  readonly peerId = 'me'.padEnd(64, '0');
  constructor(readonly code = 'ABCDEFGHJK') {}
  on(event: string, listener: (...args: any[]) => void) {
    return this.events.on(event, listener);
  }
  getPeers() {
    return [...this.peers.values()];
  }
  pathInfo() {
    return [
      { name: 'direct', kind: 'direct', direct: true, up: true },
      { name: 'nostr', kind: 'nostr', direct: false, up: true },
      { name: 'mqtt', kind: 'mqtt', direct: false, up: false },
    ];
  }
  add(p: PeerInfo) {
    this.peers.set(p.id, p);
    this.events.emit('peer-join', p);
  }
  remove(id: string) {
    const p = this.peers.get(id)!;
    this.peers.delete(id);
    this.events.emit('peer-leave', p, 'bye');
  }
  update(id: string, over: Partial<PeerInfo>, event = 'route') {
    const p = { ...this.peers.get(id)!, ...over };
    this.peers.set(id, p);
    this.events.emit(event, p);
  }
  listeners() {
    return ['peer-join', 'peer-leave', 'route', 'status'].reduce((n, e) => n + this.events.listenerCount(e), 0);
  }
}

class FakeSync implements SyncLike {
  readonly events = new Emitter<DeviceSyncEvents>();
  status: SyncStatus = { state: 'off', at: null, relays: 0, error: null };
  key: string | null = null;
  linked: string[] = [];
  syncNow = vi.fn(async () => {
    this.set({ state: 'syncing' });
    this.set({ state: 'ok', at: Date.now(), relays: 3 });
    return this.status;
  });
  unlink = vi.fn(() => {
    this.key = null;
    this.set({ state: 'off', at: null, relays: 0, error: null });
  });
  async link(keyText: string) {
    const key = parseSyncKey(keyText);
    if (!key) return { ok: false, reason: 'bad-key' };
    this.key = key;
    this.linked.push(key);
    await this.syncNow();
    return { ok: true, status: this.status };
  }
  private set(next: Partial<SyncStatus>) {
    this.status = { ...this.status, ...next };
    this.events.emit('status', this.status);
  }
}

function mount<T extends HTMLElement>(tag: string, attrs: Record<string, string> = {}): T {
  const node = document.createElement(tag) as T;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  document.body.append(node);
  return node;
}

function events(): HostlessRoomDetail[] {
  const got: HostlessRoomDetail[] = [];
  document.addEventListener('hostless-room', (e) => got.push((e as CustomEvent<HostlessRoomDetail>).detail));
  return got;
}

function setInput(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function submit(host: Element, form: string) {
  must<HTMLFormElement>(host, `form[data-form="${form}"]`).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

let clipboard: string[] = [];

beforeAll(() => {
  defineHostlessElements();
});

afterEach(() => {
  document.body.replaceChildren();
  history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockClipboard() {
  clipboard = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (t: string) => void clipboard.push(t) },
  });
}

describe('defineHostlessElements', () => {
  it('registers the four elements and is idempotent', () => {
    expect(customElements.get('hostless-lobby')).toBe(HostlessLobby);
    expect(customElements.get('hostless-link')).toBe(HostlessLink);
    expect(customElements.get('hostless-sync')).toBe(HostlessSync);
    expect(customElements.get('hostless-netcheck')).toBe(HostlessNetcheck);
    const again = defineHostlessElements();
    expect(again).toEqual({ lobby: 'hostless-lobby', link: 'hostless-link', sync: 'hostless-sync', netcheck: 'hostless-netcheck' });
    expect(customElements.get('hostless-lobby')).toBe(HostlessLobby);
  });

  it('supports a second prefix (with subclasses) and skips it the next time', () => {
    const names = defineHostlessElements('game');
    expect(names.lobby).toBe('game-lobby');
    const ctor = customElements.get('game-lobby')!;
    expect(new ctor()).toBeInstanceOf(HostlessLobby);
    expect(() => defineHostlessElements('game')).not.toThrow();
    expect(customElements.get('game-lobby')).toBe(ctor);
  });
});

describe('resolveLang', () => {
  it('matches language tags, not unrelated languages beginning with ru or en', () => {
    expect(resolveLang('RU-ru')).toBe('ru');
    expect(resolveLang('rue')).toBe('en'); // Rusyn, not Russian
  });
});

describe('<hostless-lobby>', () => {
  it('retranslates existing validation and clipboard feedback when lang changes', async () => {
    const lobby = mount<HostlessLobby>('hostless-lobby');
    lobby.join('!');
    lobby.lang = 'ru';
    expect(must(lobby, '.error').textContent).toBe('Это не похоже на код комнаты.');
    mockClipboard();
    lobby.create();
    must(lobby, '[data-action="copy"]').click();
    await flush();
    lobby.lang = 'en';
    expect(must(lobby, '[data-notice]').textContent).toBe('Link copied.');
  });

  it('keeps the host pin when sharing a joined room, never for a different room', () => {
    const lobby = mount<HostlessLobby>('hostless-lobby');
    lobby.join('#room=ABCDEFGHJK&host=1234abcd');
    lobby.room = new FakeRoom();
    expect(parseHostHint(must<HTMLInputElement>(lobby, 'input').value)).toBe('1234abcd');
    lobby.room = new FakeRoom('MNPQRSTUVW');
    expect(parseHostHint(must<HTMLInputElement>(lobby, 'input').value)).toBeNull();
  });

  it('create: dispatches hostless-room with a fresh 10-symbol code, role host and an invite link', async () => {
    const got = events();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    expect(must(lobby, '[data-mode="create"]').getAttribute('aria-pressed')).toBe('true');
    must(lobby, '[data-action="create"]').click();
    expect(got).toHaveLength(1);
    const { code, role, link } = got[0];
    expect(code).toMatch(CODE_RE);
    expect(parseRoomCode(code)).toBe(code);
    expect(role).toBe('host');
    expect(link.endsWith(`#room=${code}`)).toBe(true);
    expect(parseRoomCode(link)).toBe(code);
    // the code is shown grouped, with a Copy link button; no Share without navigator.share
    expect(must(lobby, '[data-code]').textContent).toBe(`${code.slice(0, 5)}-${code.slice(5)}`);
    expect(q(lobby, '[data-action="share"]')).toBeNull();
    mockClipboard();
    must(lobby, '[data-action="copy"]').click();
    await flush();
    expect(clipboard).toEqual([link]);
    expect(must(lobby, '[data-notice]').textContent).toBe('Link copied.');
  });

  it('create: respects code-length and param, and offers Share when navigator.share exists', () => {
    const share = vi.fn(async () => {});
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    try {
      const got = events();
      const lobby = mount<HostlessLobby>('hostless-lobby', { param: 'game', 'code-length': '8' });
      must(lobby, '[data-action="create"]').click();
      expect(got[0].code).toHaveLength(8);
      expect(got[0].link.endsWith(`#game=${got[0].code}`)).toBe(true);
      must(lobby, '[data-action="share"]').click();
      expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: got[0].link }));
    } finally {
      delete (navigator as { share?: unknown }).share;
    }
  });

  it('join: rejects an invalid code inline and accepts a link with #room=CODE', () => {
    const got = events();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    must(lobby, '[data-mode="join"]').click();
    const input = must<HTMLInputElement>(lobby, 'input');
    setInput(input, 'HELLO-WORLD');
    submit(lobby, 'join');
    expect(got).toHaveLength(0);
    expect(must(lobby, '.error').textContent).toBe('That doesn’t look like a room code.');
    expect(must(lobby, 'input').getAttribute('aria-invalid')).toBe('true');
    // typing clears the error
    setInput(must<HTMLInputElement>(lobby, 'input'), 'https://example.com/game/#room=abcde-fghjk');
    expect(must(lobby, '.error').textContent).toBe('');
    submit(lobby, 'join');
    expect(got).toEqual([{ code: 'ABCDEFGHJK', role: 'guest', link: expect.stringMatching(/#room=ABCDEFGHJK$/) }]);
    expect(must(lobby, 'input').getAttribute('aria-invalid')).toBe('false');
  });

  it('join: an empty input asks for a code', () => {
    const lobby = mount<HostlessLobby>('hostless-lobby');
    expect(lobby.join('')).toBeNull();
    expect(must(lobby, '.error').textContent).toBe('Enter a room code or link.');
  });

  it('pre-fills join mode from #room= in the page URL', () => {
    history.replaceState(null, '', '/play#room=MNPQR-STUVW');
    const got = events();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    expect(must(lobby, '[data-mode="join"]').getAttribute('aria-pressed')).toBe('true');
    expect(must<HTMLInputElement>(lobby, 'input').value).toBe('MNPQR-STUVW');
    expect(got).toHaveLength(0);
    submit(lobby, 'join');
    expect(got[0]).toMatchObject({ code: 'MNPQRSTUVW', role: 'guest' });
  });

  it('retains the pre-filled host pin when creating a room then returning to Join', () => {
    history.replaceState(null, '', '/play#room=ABCDEFGHJK&host=1234abcd');
    const got = events();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    must(lobby, '[data-mode="create"]').click();
    must(lobby, '[data-action="create"]').click();
    expect(parseHostHint(got[0].link)).toBeNull();
    expect(parseHostHint(must<HTMLInputElement>(lobby, 'input').value)).toBeNull();
    must(lobby, '[data-mode="join"]').click();
    submit(lobby, 'join');
    expect(got[1]).toMatchObject({ role: 'guest', code: 'ABCDEFGHJK' });
    expect(parseHostHint(got[1].link)).toBe('1234abcd');
  });

  it('keeps the host of pre-filled and pasted invites only for the corresponding room', () => {
    history.replaceState(null, '', '/play#room=MNPQR-STUVW&host=1234abcd');
    const got = events();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    const input = must<HTMLInputElement>(lobby, 'input');
    submit(lobby, 'join');
    expect(parseHostHint(got[0].link)).toBe('1234abcd');
    setInput(input, 'ABCDEFGHJK');
    submit(lobby, 'join');
    expect(parseHostHint(got[1].link)).toBeNull();
    setInput(input, 'https://other.example/#room=ABCDEFGHJK&host=deadbeef');
    submit(lobby, 'join');
    expect(got[2].link).toBe(`${location.origin}/play#room=ABCDEFGHJK&host=deadbeef`);
    submit(lobby, 'join');
    expect(got[3].link).toBe(got[2].link);
    setInput(input, '#room=ABCDEFGHJK');
    submit(lobby, 'join');
    expect(parseHostHint(got[4].link)).toBeNull();
  });

  it('updates the displayed player name on peer-restart alone', () => {
    const room = new FakeRoom();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    lobby.room = room;
    room.add(peer('peer', { meta: { name: 'Before' } }));
    room.update('peer', { meta: { name: 'After' } }, 'peer-restart');
    expect(must(lobby, '[data-peer] .name').textContent).toBe('After');
  });

  it('renders players from a room and follows peer-join / peer-leave', () => {
    const room = new FakeRoom();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    lobby.room = room;
    expect(must(lobby, '[data-summary]').textContent).toBe('Waiting for players…');
    expect(must(lobby, '[data-code]').textContent).toBe('ABCDE-FGHJK');
    room.add(peer('a'.repeat(64), { meta: { name: 'Ann' }, route: 'direct', rtt: 12.4 }));
    room.add(peer('b'.repeat(64), { route: 'relay', rtt: 140, state: 'away' }));
    const items = qa(lobby, '[data-peer]');
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.name')!.textContent).toBe('Ann');
    expect(items[0].querySelector('[data-route]')!.getAttribute('data-route')).toBe('direct');
    expect(items[0].textContent).toContain('12 ms');
    expect(items[1].querySelector('.name')!.textContent).toBe('bbbbbbbb');
    expect(items[1].querySelector('[data-state]')!.textContent).toBe('away');
    expect(items[1].querySelector('[data-route]')!.getAttribute('data-route')).toBe('relay');
    expect(must(lobby, '[data-summary]').textContent).toBe('Players: 2');
    room.remove('a'.repeat(64));
    expect(qa(lobby, '[data-peer]')).toHaveLength(1);
    room.remove('b'.repeat(64));
    expect(qa(lobby, '[data-peer]')).toHaveLength(0);
    expect(must(lobby, '[data-summary]').textContent).toBe('Waiting for players…');
  });

  it('renders peer names as text, never as markup', () => {
    const room = new FakeRoom();
    const lobby = mount<HostlessLobby>('hostless-lobby');
    lobby.room = room;
    const evil = '<img src=x onerror=alert(1)>';
    room.add(peer('c'.repeat(64), { meta: { name: evil } }));
    expect(q(lobby, 'img')).toBeNull();
    expect(must(lobby, '[data-peer] .name').textContent).toBe(evil);
    const link = mount<HostlessLink>('hostless-link');
    link.room = room;
    expect(q(link, 'img')).toBeNull();
  });

  it('unsubscribes when the room changes and when removed', () => {
    const a = new FakeRoom();
    const b = new FakeRoom('MNPQRSTUVW');
    const lobby = mount<HostlessLobby>('hostless-lobby');
    lobby.room = a;
    expect(a.listeners()).toBeGreaterThan(0);
    lobby.room = b;
    expect(a.listeners()).toBe(0);
    expect(b.listeners()).toBeGreaterThan(0);
    a.add(peer('d'.repeat(64)));
    expect(qa(lobby, '[data-peer]')).toHaveLength(0);
    lobby.remove();
    expect(b.listeners()).toBe(0);
    // re-attached: listening again
    document.body.append(lobby);
    expect(b.listeners()).toBeGreaterThan(0);
    b.add(peer('e'.repeat(64)));
    expect(qa(lobby, '[data-peer]')).toHaveLength(1);
  });

  it('a room whose getPeers throws does not break the element', () => {
    const room = new FakeRoom();
    room.getPeers = () => {
      throw new Error('boom');
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const lobby = mount<HostlessLobby>('hostless-lobby');
    expect(() => {
      lobby.room = room;
      room.events.emit('peer-join', peer('f'.repeat(64)));
    }).not.toThrow();
    expect(must(lobby, '[data-summary]').textContent).toBe('Waiting for players…');
  });

  it('speaks Russian with lang="ru"', () => {
    const lobby = mount<HostlessLobby>('hostless-lobby', { lang: 'ru' });
    expect(must(lobby, '[data-action="create"]').textContent).toBe('Создать комнату');
    lobby.setAttribute('lang', 'en');
    expect(must(lobby, '[data-action="create"]').textContent).toBe('Create room');
  });
});

describe('<hostless-link>', () => {
  it('keeps the live status mounted when only ping changes', () => {
    const link = mount<HostlessLink>('hostless-link');
    const room = new FakeRoom();
    link.room = room;
    room.add(peer('peer'));
    const live = must(link, '[role=status]');
    const observer = new MutationObserver(() => {});
    observer.observe(link.shadowRoot!, { childList: true });
    room.update('peer', { rtt: 80 });
    expect(observer.takeRecords().some(r => [...r.removedNodes].includes(live))).toBe(false);
    observer.disconnect();
    expect(text(link)).toContain('80 ms');
  });

  it('updates peer ids even when replacement peers have identical labels and routes', () => {
    const link = mount<HostlessLink>('hostless-link');
    for (const id of ['a', 'b']) {
      const room = new FakeRoom();
      room.add(peer(id, { meta: { name: 'Sam' } }));
      link.room = room;
      expect(must(link, '[data-peer]').dataset.peer).toBe(id);
    }
  });

  it('shows status, relay vs direct per peer, rtt and the paths tooltip', () => {
    const room = new FakeRoom();
    room.peers.set('a'.repeat(64), peer('a'.repeat(64), { route: 'direct', rtt: 18 }));
    const link = mount<HostlessLink>('hostless-link');
    link.room = room;
    expect(must(link, '.pill').getAttribute('data-status')).toBe('online');
    expect(must(link, '.state').textContent).toBe('online');
    expect(qa(link, '[data-route="direct"]')).toHaveLength(1);
    expect(text(link)).toContain('18 ms');
    expect(link.title).toContain('nostr (relay): up');
    expect(link.title).toContain('mqtt (relay): down');
    expect(link.title).toContain('direct (direct): up');

    room.update('a'.repeat(64), { route: 'relay', rtt: 95 });
    expect(qa(link, '[data-route="direct"]')).toHaveLength(0);
    expect(must(link, '[data-route="relay"]').className).toContain('route-relay');
    expect(text(link)).toContain('95 ms');

    room.add(peer('b'.repeat(64), { route: null, rtt: null }));
    expect(qa(link, '[data-route="none"]')).toHaveLength(1);

    room.status = 'offline';
    room.events.emit('status', 'offline');
    expect(must(link, '.state').className).toContain('status-offline');
  });

  it('refreshes every 2 s and stops the timer when disconnected', () => {
    vi.useFakeTimers();
    const room = new FakeRoom();
    room.peers.set('a'.repeat(64), peer('a'.repeat(64), { rtt: 30 }));
    const link = mount<HostlessLink>('hostless-link');
    link.room = room;
    expect(text(link)).toContain('30 ms');
    room.peers.set('a'.repeat(64), peer('a'.repeat(64), { rtt: 44 })); // no event
    vi.advanceTimersByTime(2000);
    expect(text(link)).toContain('44 ms');
    link.remove();
    expect(vi.getTimerCount()).toBe(0);
    expect(room.listeners()).toBe(0);
  });
});

describe('<hostless-sync>', () => {
  it('does not repopulate the unlinked key from an old pre-filled form', () => {
    const key = newSyncKey();
    history.replaceState(null, '', `/play#sync=${key}`);
    const panel = mount<HostlessSync>('hostless-sync');
    const sync = new FakeSync();
    sync.key = key;
    panel.sync = sync;
    panel.unlink();
    expect(q(panel, 'input')).toBeNull();
    must(panel, '[data-action="enter-key"]').click();
    expect(must<HTMLInputElement>(panel, 'input').value).toBe('');
  });

  it('clears entered keys when cancelled or switched to a different sync instance', () => {
    const panel = mount<HostlessSync>('hostless-sync');
    panel.sync = new FakeSync();
    must(panel, '[data-action="enter-key"]').click();
    setInput(must(panel, 'input'), newSyncKey());
    must(panel, '[data-action="cancel-key"]').click();
    must(panel, '[data-action="enter-key"]').click();
    expect(must<HTMLInputElement>(panel, 'input').value).toBe('');
    setInput(must(panel, 'input'), newSyncKey());
    panel.sync = new FakeSync();
    expect(q(panel, 'input')).toBeNull();
    must(panel, '[data-action="enter-key"]').click();
    expect(must<HTMLInputElement>(panel, 'input').value).toBe('');
  });

  it('does not show a previous key’s copy confirmation on a new account', async () => {
    mockClipboard();
    const panel = mount<HostlessSync>('hostless-sync');
    const sync = new FakeSync();
    panel.sync = sync;
    await panel.linkNew();
    must(panel, '[data-action="copy"]').click();
    await flush();
    expect(must(panel, '[data-notice]').textContent).toBe('Link copied.');
    await sync.link(newSyncKey());
    expect(must(panel, '[data-notice]').textContent).toBe('');
  });

  function sharedDevices() {
    const storage = new MemoryStorage();
    const device = () => new DeviceSync({
      app: 'game', keyStorage: storage, document: null, relays: [],
      store: { read: () => 0, write: () => {} }, merge: (local) => local,
    });
    const panel = mount<HostlessSync>('hostless-sync');
    const sync = device();
    panel.sync = sync;
    return { storage, sync, other: device(), panel };
  }

  it.each(['link-new', 'enter-key'])('does not overwrite a key linked in another tab from stale %s controls', async (action) => {
    const { panel, other } = sharedDevices();
    if (action === 'enter-key') {
      must(panel, '[data-action="enter-key"]').click();
      setInput(must(panel, 'input'), newSyncKey());
    }
    const key = newSyncKey();
    await other.link(key);
    if (action === 'enter-key') submit(panel, 'key');
    else must(panel, '[data-action="link-new"]').click();
    await flush();
    expect(other.key).toBe(key);
    expect(must(panel, '[data-key]').dataset.key).toBe(key);
  });

  it('rechecks the stored key after a transient read failure while rendering the unlinked form', async () => {
    const { panel, storage, other } = sharedDevices();
    const key = newSyncKey();
    await other.link(key);
    vi.spyOn(storage, 'getItem').mockImplementationOnce(() => { throw new Error('unavailable'); });
    must(panel, '[data-action="link-new"]').click();
    await flush();
    expect(other.key).toBe(key);
    expect(must(panel, '[data-key]').dataset.key).toBe(key);
  });

  it('finishes retrying the original unlink without removing the replacement account', async () => {
    const { panel, storage, sync, other } = sharedDevices();
    await panel.linkNew();
    storage.failWrites = true;
    panel.unlink();
    expect(sync.key).toBeNull();
    storage.failWrites = false;
    const key = newSyncKey();
    await other.link(key);
    storage.failReads = true;
    must(panel, '[data-action="retry-unlink"]').click();
    storage.failReads = false;
    expect(other.key).toBe(key);
    must(panel, '[data-action="retry-unlink"]').click();
    expect(other.key).toBe(key);
    expect(sync.key).toBe(key);
    expect(must(panel, '[data-key]').dataset.key).toBe(key);
    expect(q(panel, '[data-action="retry-unlink"]')).toBeNull();
  });

  it('does not unlink a different account after the key changes in another tab', async () => {
    const panel = mount<HostlessSync>('hostless-sync');
    const sync = new FakeSync();
    panel.sync = sync;
    await panel.linkNew();
    must(panel, '[data-action="unlink"]').click();
    sync.key = newSyncKey(); // storage can change without a status event
    must(panel, '[data-action="confirm-unlink"]').click();
    expect(sync.unlink).not.toHaveBeenCalled();
    expect(q(panel, '[data-confirm]')).toBeNull();
    expect(must(panel, '[data-key]').dataset.key).toBe(sync.key);
  });

  it('a delayed link result cannot disable or overwrite a replacement sync panel', async () => {
    const panel = mount<HostlessSync>('hostless-sync');
    const old = new FakeSync();
    panel.sync = old;
    let finish!: () => void;
    old.link = () => new Promise(resolve => { finish = () => resolve({ ok: false, reason: 'storage' }); });
    const pending = panel.linkNew();
    panel.sync = new FakeSync();
    expect(must<HTMLButtonElement>(panel, '[data-action="link-new"]').disabled).toBe(false);
    finish();
    await pending;
    expect(q(panel, '[role="alert"]')).toBeNull();
  });

  it('retranslates validation and provides a selectable link on clipboard failure', async () => {
    const panel = mount<HostlessSync>('hostless-sync');
    const sync = new FakeSync();
    panel.sync = sync;
    await panel.linkWith('!');
    panel.lang = 'ru';
    expect(must(panel, '.error').textContent).toBe('Неверный ключ.');
    await panel.linkNew();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
    try {
      must(panel, '[data-action="copy"]').click();
      await flush();
      panel.lang = 'en';
      expect(must(panel, '[data-notice]').textContent).toContain('Select the link');
      const field = must<HTMLInputElement>(panel, 'input[readonly]');
      expect(field.value).toBe(`${location.origin}/#sync=${sync.key}`);
    } finally {
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('does not retry a failed unlink after a replacement key becomes visible', async () => {
    const sync = new FakeSync();
    const panel = mount<HostlessSync>('hostless-sync');
    panel.sync = sync;
    await panel.linkNew();
    sync.unlink.mockImplementationOnce(() => false);
    panel.unlink();
    const key = newSyncKey();
    sync.key = key;
    must(panel, '[data-action="retry-unlink"]').click();
    expect(sync.unlink).toHaveBeenCalledTimes(1);
    expect(must(panel, '[data-key]').dataset.key).toBe(key);
  });

  it('offers an explicit retry when unlink could not remove the saved key', async () => {
    const sync = new FakeSync();
    const panel = mount<HostlessSync>('hostless-sync');
    panel.sync = sync;
    await panel.linkNew();
    sync.unlink.mockImplementationOnce(() => { sync.key = null; return false; });
    panel.unlink();
    expect(must(panel, '[role="alert"]').textContent).toMatch(/remove.*key/i);
    must(panel, '[data-action="retry-unlink"]').click();
    expect(sync.unlink).toHaveBeenCalledTimes(2);
    expect(panel.shadowRoot!.querySelector('[role="alert"]')).toBeNull();
  });

  it('link devices → linked view → copy, sync now, unlink with an in-panel confirm', async () => {
    mockClipboard();
    const sync = new FakeSync();
    const panel = mount<HostlessSync>('hostless-sync');
    panel.sync = sync;
    expect(must(panel, '[data-state]').textContent).toBe('Sync is off');
    must(panel, '[data-action="link-new"]').click();
    await flush();
    expect(sync.linked).toHaveLength(1);
    const key = sync.key!;
    expect(parseSyncKey(key)).toBe(key);
    expect(must(panel, '[data-key]').getAttribute('data-key')).toBe(key);
    expect(must(panel, '[data-key]').textContent).toBe(key.match(/.{4}/g)!.join('-'));
    expect(must(panel, '[data-state]').getAttribute('data-state')).toBe('ok');
    expect(must(panel, '[data-state]').textContent).toMatch(/^Synced/);

    must(panel, '[data-action="copy"]').click();
    await flush();
    expect(clipboard).toHaveLength(1);
    expect(clipboard[0].endsWith(`#sync=${key}`)).toBe(true);
    expect(clipboard[0].split('#')).toHaveLength(2);

    sync.syncNow.mockClear();
    must(panel, '[data-action="sync-now"]').click();
    await flush();
    expect(sync.syncNow).toHaveBeenCalledTimes(1);

    const confirmSpy = vi.fn(() => true);
    (globalThis as { confirm?: unknown }).confirm = confirmSpy;
    must(panel, '[data-action="unlink"]').click();
    expect(q(panel, '[data-confirm]')).not.toBeNull();
    expect(sync.unlink).not.toHaveBeenCalled();
    must(panel, '[data-action="cancel-unlink"]').click();
    expect(q(panel, '[data-confirm]')).toBeNull();
    expect(sync.key).toBe(key);
    must(panel, '[data-action="unlink"]').click();
    must(panel, '[data-action="confirm-unlink"]').click();
    expect(sync.unlink).toHaveBeenCalledTimes(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(sync.key).toBeNull();
    expect(q(panel, '[data-action="link-new"]')).not.toBeNull();
    expect(must(panel, '[data-state]').textContent).toBe('Sync is off');
  });

  it('enter key: rejects a bad key, accepts a #sync= link', async () => {
    const sync = new FakeSync();
    const panel = mount<HostlessSync>('hostless-sync');
    panel.sync = sync;
    must(panel, '[data-action="enter-key"]').click();
    setInput(must<HTMLInputElement>(panel, 'input'), 'not-a-key');
    submit(panel, 'key');
    await flush();
    expect(must(panel, '.error').textContent).toBe('That key isn’t valid.');
    expect(sync.linked).toHaveLength(0);
    const key = newSyncKey();
    setInput(must<HTMLInputElement>(panel, 'input'), `https://example.com/clicker/#sync=${key}`);
    submit(panel, 'key');
    await flush();
    expect(sync.linked).toEqual([key]);
    expect(must(panel, '[data-key]').getAttribute('data-key')).toBe(key);
  });

  it('shows a text for every sync state', () => {
    const sync = new FakeSync();
    const panel = mount<HostlessSync>('hostless-sync', { lang: 'ru' });
    panel.sync = sync;
    const seen = new Set<string>();
    for (const state of ['off', 'syncing', 'ok', 'offline', 'unreadable', 'outdated', 'error', 'paused'] as const) {
      sync.status = { state, at: null, relays: 0, error: null };
      sync.events.emit('status', sync.status);
      const shown = must(panel, '[data-state]');
      expect(shown.getAttribute('data-state')).toBe(state);
      expect(shown.textContent).not.toMatch(/sync_/);
      seen.add(shown.textContent!);
    }
    expect(seen.size).toBe(8);
  });
});

describe('<hostless-netcheck>', () => {
  const report: NetworkReport = {
    nostr: [
      { url: 'wss://relay.one', ok: true, connectMs: 41.2, echoMs: 88, error: null },
      { url: 'wss://relay.two', ok: false, connectMs: null, echoMs: null, error: 'timeout' },
    ],
    mqtt: [{ url: 'wss://broker.example/mqtt', ok: true, connectMs: 60, echoMs: 120, error: null }],
    webrtc: { available: true, nat: 'cone', candidates: [] },
    summary: { relays: 2, direct: 'likely', ok: true },
  };

  it('renders the report from an injected check function', async () => {
    const check = vi.fn(async () => report);
    const el = mount<HostlessNetcheck>('hostless-netcheck');
    el.options = { timeoutMs: 1234 };
    el.check = check;
    must(el, '[data-action="check"]').click();
    expect(must(el, '[data-action="check"]').textContent).toBe('Checking…');
    await flush();
    expect(check).toHaveBeenCalledWith({ timeoutMs: 1234 });
    const rows = qa(el, 'tbody tr');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('wss://relay.one');
    expect(rows[0].textContent).toContain('ok');
    expect(rows[0].textContent).toContain('41 ms');
    expect(rows[0].textContent).toContain('88 ms');
    expect(rows[1].getAttribute('data-ok')).toBe('false');
    expect(rows[1].textContent).toContain('fail');
    expect(rows[1].textContent).toContain('timeout');
    expect(must(el, '[data-webrtc]').textContent).toBe('available');
    expect(must(el, '[data-nat]').textContent).toBe('cone');
    expect(must(el, '[data-verdict]').getAttribute('data-verdict')).toBe('ok');
    expect(must(el, '[data-action="check"]').textContent).toBe('Check connection');
  });

  it('keeps the report live region in place across an asynchronous check', async () => {
    const el = mount<HostlessNetcheck>('hostless-netcheck');
    el.check = async () => report;
    const live = must(el, '[data-report]');
    await el.run();
    expect(must(el, '[data-report]')).toBe(live);
  });

  it('displays the failure even when a check rejects with an empty message', async () => {
    const el = mount<HostlessNetcheck>('hostless-netcheck');
    el.check = async () => { throw new Error(); };
    expect(await el.run()).toBeNull();
    expect(must(el, '[role="alert"]').textContent).toMatch(/Check failed/);
  });

  it('shows a failed recheck instead of the previous report', async () => {
    const el = mount<HostlessNetcheck>('hostless-netcheck');
    el.check = async () => report;
    await el.run();
    expect(must(el, '[data-verdict]').getAttribute('data-verdict')).toBe('ok');
    el.check = async () => {
      throw new Error('no network');
    };
    await expect(el.run()).resolves.toBeNull();
    expect(el.report).toBeNull();
    expect(q(el, '[data-verdict]')).toBeNull();
    expect(must(el, '.error').textContent).toBe('Check failed: no network');
  });
});
