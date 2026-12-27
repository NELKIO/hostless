import { createDeviceSync, createPublicStats, deviceId, ledger, type Ledger } from '../src/index.js';
import { defineHostlessElements } from '../src/ui/index.js';
import { $, expose, storageRelays } from './common.js';

defineHostlessElements();

const APP = 'hostless-demo-clicker';
const KEY = `${APP}:save`;
interface Save {
  ledger: Ledger;
}

const read = (): Save => JSON.parse(localStorage.getItem(KEY) ?? '{"ledger":{}}');
const write = (next: Save) => localStorage.setItem(KEY, JSON.stringify(next));
const clicks = (save: Save) => Number(ledger.total(save.ledger).clicks ?? 0);

// Both clicks and incoming sync merges must read the latest save *inside* the same lock.
if (!navigator.locks) $('#warning').textContent = 'This browser cannot coordinate tabs. Use the clicker in one tab only.';
async function updateAtomic(change: (save: Save) => Save) {
  const update = () => write(change(read()));
  if (navigator.locks) await navigator.locks.request(KEY, update);
  else update();
}
window.addEventListener('storage', (event) => {
  if (event.key === KEY) render();
});

const relays = storageRelays();
const sync = createDeviceSync<Save>({
  app: APP,
  store: { read, write, updateAtomic },
  // a join: the per-device maximum of every counter
  merge: (local, remotes) => ({ ledger: remotes.reduce((l, r) => ledger.merge(l, r.ledger), local.ledger) }),
  ...(relays ? { relays } : {}),
});
const stats = createPublicStats({ app: APP, report: () => ({ clicks: Number(ledger.of(read().ledger, [deviceId(APP)]).clicks ?? 0) }), ...(relays ? { relays } : {}) });

function render() {
  try {
    const count = clicks(read());
    $('#count').textContent = count.toLocaleString();
    expose('__clicker', { clicks: count, sync: sync.status, key: sync.key });
  } catch {
    $('#error').textContent = 'Could not load progress. Check browser storage.';
  }
}

$('#click').addEventListener('click', async () => {
  try {
    await updateAtomic((save) => ({ ledger: ledger.record(save.ledger, deviceId(APP), { clicks: clicks(save) + 1 }) }));
    $('#error').textContent = '';
    render();
    sync.schedule();
    stats.schedule();
  } catch {
    $('#error').textContent = 'Click not saved. Check browser storage and try again.';
  }
});

async function world() {
  try {
    const t = await stats.totals();
    if (!stats.reachable) throw new Error('offline');
    $('#world').textContent = `${t.players} browser${t.players === 1 ? '' : 's'} clicked ${(t.sums.clicks ?? 0).toLocaleString()} times in total.`;
  } catch {
    $('#world').textContent = 'The relays could not be reached.';
  }
}
$('#refresh').addEventListener('click', () => void world());

($('#sync') as HTMLElement & { sync: unknown }).sync = sync;
sync.events.on('status', render);
sync.events.on('merged', render);
void sync.start();
render();
void world();
