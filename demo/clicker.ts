import { createDeviceSync, createPublicStats, defaultLocks, deviceId, ledger, type Ledger } from '../src/index.js';
import { defineHostlessElements } from '../src/ui/index.js';
import { $, expose, storageRelays } from './common.js';

defineHostlessElements();

const APP = 'hostless-demo-clicker';
const KEY = `${APP}:save`;
interface Save {
  ledger: Ledger;
}

function validSave(save: Save): boolean {
  const entries = save?.ledger;
  return !!entries && typeof entries === 'object' && !Array.isArray(entries) &&
    Object.values(entries).every(entry => typeof entry?.clicks === 'number' && Number.isSafeInteger(entry.clicks) && entry.clicks >= 0);
}

const clicks = (save: Save) => Number(ledger.total(save.ledger).clicks ?? 0);
let current: Save = { ledger: {} };
const read = () => current;
const button = $('#click') as HTMLButtonElement;
button.disabled = true;
let channel: BroadcastChannel | null = null;
try {
  if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(KEY);
} catch {
  // Some browser privacy settings expose the constructor but deny access.
}
function warnSingleTab() {
  $('#warning').textContent = 'Limited tab coordination. Use the clicker in one tab only.';
}
if (!defaultLocks() || !channel) warnSingleTab();

// A Web Lock alone cannot make another renderer's localStorage cache current. Serialize
// reads and writes in IndexedDB; import the original localStorage save on first use.
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(APP, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('progress');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
const database = openDatabase();
async function updateAtomic(change: (save: Save) => Save) {
  const db = await database;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('progress', 'readwrite');
    const store = tx.objectStore('progress');
    const request = store.get(KEY);
    let next: Save;
    tx.onabort = () => reject(tx.error);
    request.onsuccess = () => {
      try {
        const saved: Save = request.result ?? JSON.parse(localStorage.getItem(KEY) ?? '{"ledger":{}}');
        if (!validSave(saved)) throw new Error('Invalid clicker progress');
        next = change(saved);
        if (!validSave(next)) throw new Error('Invalid clicker update');
        store.put(next, KEY);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
    tx.oncomplete = () => {
      current = { ledger: ledger.merge(current.ledger, next.ledger) };
      try {
        channel?.postMessage(next);
      } catch {
        // The transaction already committed. A notification failure is not a failed save.
        channel = null;
        warnSingleTab();
      }
      resolve();
    };
  });
}
const write = (next: Save) => updateAtomic((save) => ({ ledger: ledger.merge(save.ledger, next.ledger) }));
channel?.addEventListener('message', ({ data }) => {
  if (!validSave(data)) return;
  current = { ledger: ledger.merge(current.ledger, data.ledger) };
  render();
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
void world();

try {
  await updateAtomic((save) => save);
  ($('#sync') as HTMLElement & { sync: unknown }).sync = sync;
  sync.events.on('status', render);
  sync.events.on('merged', render);
  button.disabled = false;
  void sync.start();
  render();
} catch {
  $('#error').textContent = 'Could not load progress. Check browser storage.';
}
