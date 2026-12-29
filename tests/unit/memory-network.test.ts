import { expect, it } from 'vitest';
import { world } from '../helpers.js';

it('requires a fresh direct binding when a peer replaces its endpoint', async () => {
  const w = world();
  const a = w.net.attach('direct', 'a');
  const old = w.net.attach('direct', 'b');
  const gone: unknown[] = [];
  a.events.on('via-gone', (via) => gone.push(via));
  a.events.on('frame', (_, via) => a.bind('b', via));
  a.bind('b', 'b');
  expect(a.reachable('b')).toBe(true);
  old.send('a', Uint8Array.of(1));
  const replacement = w.net.attach('direct', 'b');
  expect(a.reachable('b')).toBe(false);
  await w.run(50); // the old endpoint's in-flight frame cannot bind its replacement
  expect(a.reachable('b')).toBe(false);
  replacement.send('a', Uint8Array.of(2));
  await w.run(50);
  expect(a.reachable('b')).toBe(true);
  old.close();
  expect(a.reachable('b')).toBe(true);
  expect(gone).toEqual(['b']);
});
