/**
 * `<hostless-sync>`: link devices without an account. Shows the sync status; when unlinked offers
 * "Link devices" (a fresh key) and "Enter key"; when linked shows the key, a copyable `#sync=` link,
 * "Sync now" and "Unlink" (with an in-panel confirm step).
 *
 *   attributes  lang="en|ru"
 *   property    sync: DeviceSync | null
 */
import { formatSyncKey, inviteLink, newSyncKey, parseSyncKey } from '../code.js';
import type { SyncState, SyncStatus } from '../sync/device-sync.js';
import type { Unsubscribe } from '../util/emitter.js';
import type { StringKey } from './i18n.js';
import { HostlessElement, copyText, el, pageBase, pageHref, report, safe, type SyncLike } from './base.js';

const STATES: readonly SyncState[] = ['off', 'syncing', 'ok', 'offline', 'unreadable', 'outdated', 'error', 'paused'];

// Structural adapters with the original single-argument link and no-argument unlink still fit.
interface PanelSync extends SyncLike {
  link(key: string, expectedKey?: string | null): ReturnType<SyncLike['link']>;
  unlink(expectedKey?: string | null): ReturnType<SyncLike['unlink']>;
}

let counter = 0;

export class HostlessSync extends HostlessElement {
  private _sync: PanelSync | null = null;
  private offSync: Unsubscribe | null = null;
  private entering = false;
  private confirming: string | null = null;
  private failedUnlink: { key: string | null } | null = null;
  private linking: symbol | null = null;
  private keyError: StringKey | '' = '';
  private notice: { key: string; message: 'copied' | 'copyFailed' } | null = null;
  private started = false;
  private keyInput: HTMLInputElement | null = null;
  private readonly uid = `hl-sync-${++counter}`;

  get sync(): SyncLike | null {
    return this._sync;
  }

  set sync(sync: SyncLike | null | undefined) {
    const next = sync ?? null;
    if (next === this._sync) return;
    this.offSync?.();
    this.offSync = null;
    if (this._sync) {
      this.entering = false;
      if (this.keyInput) this.keyInput.value = '';
    }
    this._sync = next;
    this.linking = null;
    this.failedUnlink = null;
    this.confirming = null;
    this.keyError = '';
    this.notice = null;
    if (this.connected) this.subscribe();
    this.refresh();
  }

  protected override attached(): void {
    if (!this.started) {
      this.started = true;
      // a `#sync=KEY` link opened on this device pre-fills the key form
      const fromLink = parseSyncKey(pageHref());
      if (fromLink) {
        this.entering = true;
        this.input().value = formatSyncKey(fromLink);
      }
    }
    this.subscribe();
  }

  protected override detached(): void {
    this.offSync?.();
    this.offSync = null;
  }

  private subscribe(): void {
    const sync = this._sync;
    if (!sync || this.offSync) return;
    try {
      const off = sync.events?.on('status', safe(() => this.refresh()));
      this.offSync = typeof off === 'function' ? off : null;
    } catch (error) {
      report(error);
    }
  }

  private currentKey(): string | null {
    try {
      const key = this._sync?.key ?? null;
      return key && parseSyncKey(key) ? key : null;
    } catch {
      return null;
    }
  }

  private currentStatus(): SyncStatus {
    try {
      const s = this._sync?.status;
      if (s && STATES.includes(s.state)) return s;
    } catch {
      /* fall through */
    }
    return { state: 'off', at: null, relays: 0, error: null };
  }

  private input(): HTMLInputElement {
    this.keyInput ??= el('input', {
      attrs: { id: `${this.uid}-key`, type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'data-focus': 'key-input' },
      on: {
        input: () => {
          if (!this.keyError) return;
          this.keyError = '';
          this.refresh();
        },
      },
    });
    return this.keyInput;
  }

  private statusText(status: SyncStatus): string {
    if (status.state === 'ok' && typeof status.at === 'number' && status.at > 0) {
      try {
        const time = new Date(status.at).toLocaleTimeString(this.locale, { hour: '2-digit', minute: '2-digit' });
        return this.t('sync_okAt', { time });
      } catch {
        /* no Intl */
      }
    }
    return this.t(`sync_${status.state}` as StringKey);
  }

  /** Link with a fresh key (the "Link devices" button). */
  async linkNew(): Promise<boolean> {
    return this.linkWith(newSyncKey());
  }

  /** Link with a key or `#sync=` link typed by the user (the "Enter key" form). */
  async linkWith(text: string = this.input().value): Promise<boolean> {
    const sync = this._sync;
    if (!sync || this.linking || this.failedUnlink) return false;
    // The form may still look unlinked after another tab has installed a key.
    if (this.currentKey()) {
      this.refresh();
      return false;
    }
    const raw = String(text ?? '').trim();
    const key = raw ? parseSyncKey(raw) : null;
    if (!key) {
      this.keyError = raw ? 'badKey' : 'emptyKey';
      this.refresh();
      return false;
    }
    const attempt = Symbol();
    this.linking = attempt;
    this.keyError = '';
    this.refresh();
    let ok = false;
    try {
      const result = await sync.link(key, null);
      ok = !!result?.ok;
      if (this.linking !== attempt) return ok;
      if (!ok) this.keyError = result?.reason === 'bad-key' ? 'badKey' : result?.reason === 'storage' ? 'storageFail' : 'linkFailed';
    } catch (error) {
      report(error);
      if (this.linking !== attempt) return false;
      this.keyError = 'linkFailed';
    }
    this.linking = null;
    if (ok) {
      this.entering = false;
      this.input().value = '';
    }
    this.refresh();
    return ok;
  }

  /** Unlink this device right away (the confirmed "Unlink" button). */
  unlink(): void {
    this.entering = false;
    if (this.keyInput) this.keyInput.value = '';
    const target = this.failedUnlink ?? { key: this.confirming ?? this.currentKey() };
    this.confirming = null;
    this.linking = null;
    this.notice = null;
    try {
      this.failedUnlink = this._sync?.unlink(target.key) === false ? target : null;
    } catch (error) {
      this.failedUnlink = target;
      report(error);
    }
    this.refresh();
  }

  private syncNow(): void {
    const sync = this._sync;
    if (!sync) return;
    try {
      void Promise.resolve(sync.syncNow()).then(undefined, report).finally(() => this.refresh());
    } catch (error) {
      report(error);
    }
    this.refresh();
  }

  private async copy(link: string, key: string): Promise<void> {
    if (this.currentKey() !== key) return this.refresh();
    const ok = await copyText(link);
    if (this.currentKey() !== key) return;
    this.notice = { key, message: ok ? 'copied' : 'copyFailed' };
    this.refresh();
  }

  private button(key: StringKey, action: string, onClick: () => unknown, cls = '', disabled = false): HTMLButtonElement {
    return el('button', { class: cls, text: this.t(key), attrs: { type: 'button', 'data-action': action, 'data-focus': action, disabled }, on: { click: onClick } });
  }

  private unlinkedView(): HTMLElement[] {
    const parts: HTMLElement[] = [el('p', { class: 'muted', text: this.t('syncIntro') })];
    if (!this.entering) {
      parts.push(
        el(
          'div',
          { class: 'row' },
          this.button('linkDevices', 'link-new', () => this.linkNew(), 'primary', !!this.linking || !this._sync),
          this.button('enterKey', 'enter-key', () => {
            this.entering = true;
            this.refresh();
            this.input().focus();
          }, '', !this._sync),
        ),
      );
      if (this.keyError) parts.push(el('p', { class: 'error', text: this.t(this.keyError), attrs: { role: 'alert' } }));
      return parts;
    }
    const input = this.input();
    const errorId = `${this.uid}-error`;
    input.setAttribute('placeholder', this.t('keyPlaceholder'));
    input.setAttribute('aria-invalid', String(!!this.keyError));
    if (this.keyError) input.setAttribute('aria-describedby', errorId);
    else input.removeAttribute('aria-describedby');
    parts.push(
      el(
        'form',
        {
          class: 'stack',
          attrs: { novalidate: true, 'data-form': 'key' },
          on: {
            submit: (e) => {
              e.preventDefault();
              return this.linkWith();
            },
          },
        },
        el('label', { text: this.t('keyLabel'), attrs: { for: input.id } }),
        input,
        el(
          'div',
          { class: 'row' },
          el('button', { class: 'primary', text: this.t('submitKey'), attrs: { type: 'submit', 'data-action': 'submit-key', 'data-focus': 'submit-key', disabled: !!this.linking || !this._sync } }),
          this.button('cancel', 'cancel-key', () => {
            this.entering = false;
            input.value = '';
            this.keyError = '';
            this.refresh();
          }),
        ),
        el('p', { class: 'error', text: this.keyError && this.t(this.keyError), attrs: { id: errorId, role: 'alert' } }),
      ),
    );
    return parts;
  }

  private linkedView(key: string, status: SyncStatus): HTMLElement[] {
    const link = inviteLink(key, { param: 'sync', base: pageBase() });
    const parts: HTMLElement[] = [
      el(
        'div',
        { class: 'stack' },
        el('span', { class: 'muted', text: this.t('yourKey') }),
        el('div', { class: 'code', text: formatSyncKey(key), attrs: { 'data-key': key } }),
        el('p', { class: 'muted', text: this.t('keyHint') }),
      ),
    ];
    if (this.notice?.message === 'copyFailed') {
      parts.push(el('input', {
        attrs: { type: 'text', readonly: true, value: link, 'aria-label': this.t('linkField'), 'data-focus': 'sync-link' },
        on: { focus: (e) => (e.target as HTMLInputElement).select() },
      }));
    }
    if (this.confirming) {
      parts.push(
        el(
          'div',
          { class: 'stack', attrs: { role: 'group', 'data-confirm': '' } },
          el('p', { text: this.t('unlinkConfirm') }),
          el('div', { class: 'row' }, this.button('unlink', 'confirm-unlink', () => {
            // Another tab can replace the saved key without notifying this panel.
            if (this.currentKey() === key) this.unlink();
            else this.refresh();
          }, 'danger'), this.button('cancel', 'cancel-unlink', () => {
            this.confirming = null;
            this.refresh();
          })),
        ),
      );
    } else {
      parts.push(
        el(
          'div',
          { class: 'row' },
          this.button('copyLink', 'copy', () => this.copy(link, key), 'primary'),
          this.button('syncNow', 'sync-now', () => this.syncNow(), '', status.state === 'syncing'),
          this.button('unlink', 'unlink', () => {
            this.confirming = key;
            this.refresh();
          }),
        ),
      );
    }
    return parts;
  }

  protected render(): void {
    const status = this.currentStatus();
    const key = this.currentKey();
    if (key !== this.confirming) this.confirming = null;
    if (key !== this.notice?.key) this.notice = null;
    const cls = status.state === 'ok' ? 'is-ok' : status.state === 'syncing' || status.state === 'paused' ? 'is-warn' : status.state === 'off' ? 'muted' : 'is-bad';
    const head = el(
      'p',
      { attrs: { role: 'status', 'aria-live': 'polite', 'data-state': status.state } },
      el('span', { class: `badge ${cls}` }, el('span', { class: 'dot', attrs: { 'aria-hidden': 'true' } }), this.statusText(status)),
    );
    if (key && key !== this.failedUnlink?.key) this.failedUnlink = null;
    const retry = this.failedUnlink;
    const body = retry ? [
      el('p', { class: 'error', text: this.t('unlinkFailed'), attrs: { role: 'alert' } }),
      this.button('unlink', 'retry-unlink', () => {
        const current = this.currentKey();
        if (retry === this.failedUnlink && (!current || current === retry.key)) this.unlink();
        else this.refresh();
      }, 'danger'),
    ] : key ? this.linkedView(key, status) : this.unlinkedView();
    const notice = el('p', { class: 'muted', text: this.notice ? this.t(this.notice.message) : '', attrs: { 'aria-live': 'polite', 'data-notice': '' } });
    this.mount(el('div', { class: 'card', attrs: { part: 'card' } }, head, ...body, notice));
  }
}
