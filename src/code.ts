import { randomBytes, type RandomBytes } from './util/bytes.js';

/**
 * Room codes and sync keys: 32 symbols without look-alikes (no I, O, 0, 1), 5 bits each.
 * A 10-symbol room code carries 50 bits; a 32-symbol sync key 160 bits.
 */
export const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 10;
export const SYNC_KEY_LENGTH = 32;

export function randomCode(length: number, random: RandomBytes = randomBytes): string {
  return [...random(length)].map((byte) => ALPHABET[byte & 31]).join('');
}

export const newRoomCode = (length = ROOM_CODE_LENGTH, random?: RandomBytes): string => randomCode(length, random);
export const newSyncKey = (random?: RandomBytes): string => randomCode(SYNC_KEY_LENGTH, random);

export interface ParseOptions {
  /** exact length expected (default: room codes 10, sync keys 32) */
  length?: number;
  /** link parameter that may carry the code, as in `#room=CODE` or `?room=CODE` */
  param?: string;
}

function matchesParam(name: string, param: string): boolean {
  if (name.toLowerCase() === param.toLowerCase()) return true;
  try {
    return decodeURIComponent(name.replace(/\+/g, ' ')).toLowerCase() === param.toLowerCase();
  } catch {
    return false;
  }
}

function paramValue(text: string, param: string): string | undefined {
  // Split before decoding so escaped delimiters belong to the name, not the surrounding link.
  for (const [, name, value] of text.matchAll(/(?:^|[#?&])([^#?&=]*)=([^&#\s]*)/g)) {
    if (matchesParam(name, param)) return value;
  }
  return undefined;
}

/**
 * A code from user input: the bare code (any case, spaces and dashes ignored) or a link that
 * carries it as `param=CODE` in its fragment or query. null when it is not a valid code.
 */
export function parseCode(value: unknown, { length = ROOM_CODE_LENGTH, param = 'room' }: ParseOptions = {}): string | null {
  const text = String(value ?? '').trim();
  if (!text || text.length > 4096) return null;
  let raw = paramValue(text.split('#', 2)[1] ?? '', param) ?? paramValue(text, param) ?? text;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* keep as is */
  }
  const code = raw.replace(/[\s-]/g, '').toUpperCase();
  if (code.length !== length) return null;
  for (const symbol of code) if (!ALPHABET.includes(symbol)) return null;
  return code;
}

export const parseRoomCode = (value: unknown, options: ParseOptions = {}) => parseCode(value, { param: 'room', ...options });
export const parseSyncKey = (value: unknown, options: ParseOptions = {}) =>
  parseCode(value, { param: 'sync', length: SYNC_KEY_LENGTH, ...options });

/** `ABCDE-FGHJK` style grouping for display. */
export function formatCode(code: string, group = 5): string {
  return code.match(new RegExp(`.{1,${group}}`, 'g'))?.join('-') ?? code;
}

export const formatSyncKey = (key: string) => formatCode(key, 4);

/**
 * A shareable link: remove any previous invitation or sync key before appending `#param=code`.
 * Other query parameters are preserved. The new code lives only in the fragment.
 */
export function inviteLink(code: string, { param = 'room', base, host }: { param?: string; base?: string; host?: string } = {}): string {
  const href = base ?? globalThis.location?.href ?? '';
  let clean = href.split('#')[0];
  const query = clean.indexOf('?');
  if (query !== -1) {
    const reserved = new Set(['room', 'sync', 'host', param.toLowerCase()]);
    // Preserve unrelated URL bytes (flags, custom escaping and relative links).
    const keep = clean.slice(query + 1).split('&').filter((part) => {
      const name = new URLSearchParams(part).keys().next().value;
      return name === undefined || !reserved.has(name.toLowerCase());
    }).join('&');
    clean = clean.slice(0, query) + (keep ? `?${keep}` : '');
  }
  // `host`: the inviting player's peer id (shortened to 16 hex); guests then accept a match only
  // from that identity, even if someone else holding the code tries to start one first
  return `${clean}#${encodeURIComponent(param)}=${encodeURIComponent(code)}${host ? `&host=${encodeURIComponent(host.slice(0, 16).toLowerCase())}` : ''}`;
}

/** The host hint of an invite link (`&host=…`), or null. */
export function parseHostHint(value: unknown): string | null {
  const text = String(value ?? '');
  const fragment = text.split('#', 2)[1] ?? '';
  const m = /(?:^|[#?&])host=([0-9a-f]{8,64})(?:$|[&#\s])/i.exec(/(?:^|&)(?:room|host)=/i.test(fragment) ? fragment : text);
  return m ? m[1].toLowerCase() : null;
}

/** Remove `param=…` from the current URL fragment (after the code was read), keeping history clean. */
export function consumeLinkParam(param = 'room'): void {
  try {
    const loc = globalThis.location;
    if (!loc?.hash) return;
    const rest = loc.hash
      .slice(1)
      .split('&')
      .filter((part) => {
        const eq = part.indexOf('=');
        return part && (eq === -1 || !matchesParam(part.slice(0, eq), param));
      });
    const url = loc.pathname + loc.search + (rest.length ? '#' + rest.join('&') : '');
    globalThis.history?.replaceState?.(globalThis.history.state, '', url);
  } catch {
    /* sandboxed */
  }
}
