<div align="center">

<img src="https://raw.githubusercontent.com/NELKIO/hostless/main/docs/assets/logo.svg" width="120" alt="логотип hostless">

# hostless

**Мультиплеер для статических сайтов с резервными путями связи.**

WebRTC, когда он работает · публичные ретрансляторы, когда нет · возобновляемые матчи · прогресс на всех устройствах — и никакого своего сервера.

[English](README.md) | **Русский**

[![CI](https://img.shields.io/github/actions/workflow/status/NELKIO/hostless/ci.yml?branch=main&label=CI&logo=github)](https://github.com/NELKIO/hostless/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hostless?color=cb3837&logo=npm)](https://www.npmjs.com/package/hostless)
[![downloads](https://img.shields.io/npm/dm/hostless?color=blue)](https://www.npmjs.com/package/hostless)
[![tests](https://img.shields.io/badge/tests-unit%20%2B%20integration%20%2B%20e2e-brightgreen)](docs/testing.md)
[![license](https://img.shields.io/github/license/NELKIO/hostless?color=lightgrey)](LICENSE)
[![stars](https://img.shields.io/github/stars/NELKIO/hostless?style=flat&color=yellow)](https://github.com/NELKIO/hostless/stargazers)

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-333333?style=for-the-badge&logo=webrtc&logoColor=white)](https://webrtc.org/)
[![Nostr](https://img.shields.io/badge/Nostr-8E44AD?style=for-the-badge&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTEzIDIgNCAxNGg2bC0xIDggOS0xMmgtNmwxLTh6Ii8+PC9zdmc+)](https://nostr.com/)
[![MQTT](https://img.shields.io/badge/MQTT-660066?style=for-the-badge&logo=mqtt&logoColor=white)](https://mqtt.org/)
[![GitHub Pages](https://img.shields.io/badge/GitHub_Pages-222222?style=for-the-badge&logo=githubpages&logoColor=white)](https://pages.github.com/)

[**Демо**](https://nelkio.github.io/hostless/) · [Документация](docs/architecture.md) · [npm](https://www.npmjs.com/package/hostless) · [Для ИИ-агентов](AGENTS.md)

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/NELKIO/hostless/main/docs/assets/paths.svg" width="760" alt="Игроки A и B связаны одновременно через WebRTC, Nostr-релеи и MQTT-брокеры">
</p>

## Зачем

Вы сделали браузерную игру на GitHub Pages и хотите, чтобы друзья играли вместе, но без сервера,
базы данных, аккаунтов и ежемесячного счёта. Одного WebRTC бывает мало: симметричный NAT, VPN, корпоративный Wi‑Fi или мобильный оператор
могут помешать прямому соединению. А после перезагрузки страницы нужно восстановить партию.

hostless объединяет сетевой код трёх игр, в которые играли из разных стран через нестабильные сети:

<table>
<tr>
<td width="50%" valign="top">

🛰️ **Если WebRTC недоступен**<br>
Если прямой канал не открылся или перестал отвечать, сообщения могут идти через публичные Nostr-релеи и MQTT-брокеры без TURN-сервера.

</td>
<td width="50%" valign="top">

🧱 **На нестабильной сети**<br>
Нумерация, выборочные подтверждения, повторные отправки по доступным путям, контроль перегрузки и замена зависших сокетов Nostr.

</td>
</tr>
<tr>
<td width="50%" valign="top">

💾 **Возобновление матча**<br>
Если место сохраняется в браузере, TurnMatch записывает подписанный ход в журнал *до* отправки. После перезагрузки можно восстановить ключ игрока и историю.

</td>
<td width="50%" valign="top">

📬 **Результат после выхода**<br>
Если релей сохранил итоговую историю в почтовом ящике, вернувшийся игрок может получить и проверить её, даже когда остальные уже вышли.

</td>
</tr>
<tr>
<td width="50%" valign="top">

🔄 **Прогресс на всех устройствах**<br>
Устройства с общим ключом обмениваются зашифрованным CRDT-документом через Nostr. Счётчик `ledger` складывает прогресс разных устройств без повторного учёта одних и тех же данных.

</td>
<td width="50%" valign="top">

🔐 **Шифрование и подписи**<br>
Данные между игроками шифруются парным ключом. Релеи и брокеры видят топики, размеры и время передачи, а в открытых заголовках DATA — идентификаторы обоих игроков. По ним можно связать сеансы общения даже после перезагрузки с тем же сохранённым местом.

</td>
</tr>
</table>

## Содержание

[Установка](#установка) · [Полная игра](#полная-пошаговая-игра) · [Что будет, если…](#что-будет-если) ·
[Сессии](#три-вида-сессий) · [Синхронизация](#прогресс-на-всех-устройствах) · [Как это устроено](#как-это-устроено) ·
[Сравнение](#сравнение) · [Качество](#качество) · [Ограничения](#ограничения)

## Установка

```sh
npm i hostless
```

Без сборщика — браузерный бандл (Trystero для WebRTC подгружается лениво при первом использовании):

```html
<script type="module">
  import { createTurnMatch } from 'https://cdn.jsdelivr.net/npm/hostless/dist/browser/hostless.js';
</script>
```

## Полная пошаговая игра

Подключите своё поле `board` с ячейками `data-cell="0"`…`"8"` и функцию `render(state, myTurn)`.
В лобби `state` может быть `null`.

```js
import { createTurnMatch, newRoomCode, parseRoomCode, parseHostHint, inviteLink, savedRole } from 'hostless';

// 1. Ваши правила — четыре чистые функции. hostless выполняет их на каждом устройстве и проверяет каждый ход.
const ticTacToe = {
  setup: (lineups, { seed }) => ({ board: Array(9).fill(null), next: parseInt(seed[0], 16) % 2 }),
  turn: (s) => (s.winner != null || s.board.every((c) => c !== null) ? null : s.next),
  apply: (s, seat, cell) => {
    if (!Number.isInteger(cell) || s.board[cell] !== null) return null; // недопустимый ход отклоняется везде
    const board = s.board.with(cell, seat);
    const won = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]].some((l) => l.every((i) => board[i] === seat));
    return { board, next: 1 - seat, winner: won ? seat : null };
  },
  result: (s) => (s.winner != null ? { winner: s.winner } : s.board.every((c) => c !== null) ? { winner: null, draw: true } : null),
};

// 2. Комната: создатель — хост, по ссылке заходит гость.
const joining = parseRoomCode(location.href);
const code = joining ?? newRoomCode();
const app = { id: 'my-tic-tac-toe', protocol: 1 };
const host = parseHostHint(location.href);
const role = joining ? savedRole(app.id, code, { host }) ?? 'guest' : 'host';
const match = await createTurnMatch({
  app, code, role, host, engine: ticTacToe,
});
match.room.on('incompatible', () => alert('Версии игры не совпадают. Обновите страницу.'));
if (role === 'host') {
  const link = inviteLink(code, { host: match.room.peerId });
  history.replaceState(history.state, '', link);
  console.log('Приглашение:', link);
}
if (match.phase === 'lobby') match.ready({ name: 'Аня' });

// 3. Игра.
match.on('change', () => render(match.state, match.myTurn));
render(match.state, match.myTurn);
match.on('result', (r) => alert(r.draw ? 'Ничья' : r.winner === match.mySeat ? 'Победа' : 'Поражение'));
board.onclick = (e) => {
  const cell = e.target.dataset.cell;
  if (cell != null && !match.move(Number(cell))) console.warn('Ход отклонён');
};
```

Чтобы продолжить матч, откройте ту же ссылку в том же браузере. Проверьте `match.seat?.persistent`:
без доступного хранилища и Web Locks место живёт только в памяти. `savedRole` по умолчанию ищет место
`TurnMatch`; для `HostAuthority` вызовите `savedRole(app.id, code, { session: 'authority', host })`.
В обоих случаях подсказка `host` из доверенной ссылки позволяет восстановить роль хоста только при
совпадении идентификатора. Передайте её в функцию создания сессии для обеих ролей. Если вернуть
прежнего хоста не удалось, вы получите `HostlessError` с кодом `host-mismatch`, а не нового хоста.

**Код комнаты — приглашение.** Привязка к хосту ограничивает выбор подписанного заголовка матча,
но не доступ в лобби. Данные `ready(...)` видны всем участникам комнаты: не передавайте секреты.
Любой владелец кода может расшифровать историю из почтового ящика.

**Меняйте `app.protocol` при каждом изменении правил или формата обмена.** TurnMatch сравнивает
отпечатки начального состояния, а не сами правила. При несовпадении протоколов комната сообщает
об этом событием `incompatible`; предложение обновиться показывает ваш код.

Фабрики сессий отклоняют журнал с другой версией протокола (`protocol-mismatch`). В сохранениях
до 0.3 версии протокола нет, и они считаются совместимыми. Если их нельзя безопасно воспроизвести,
используйте новый `app.id`, например `my-tic-tac-toe-v2`.

### Только локальные вкладки

`paths` и `nostr.relays` не управляют почтовым ящиком TurnMatch: даже при `paths: ['direct']`
он по умолчанию использует публичные Nostr-релеи. Для своего ящика задайте `mailboxRelays`,
для отключения — `mailbox: false`. У WebRTC свои серверы сигнализации и STUN, по умолчанию публичные.
Для игры без внешних соединений в двух вкладках одного источника (origin) замените определение `role`
и вызов `createTurnMatch` выше. В первой вкладке создайте комнату, во второй откройте ссылку-приглашение.
Роли задаём явно: обе вкладки видят одно хранилище.

```js
const role = joining ? 'guest' : 'host';
const match = await createTurnMatch({
  app, code, role, host, engine: ticTacToe, paths: ['broadcast'], mailbox: false,
});
```

## Что будет, если…

| ситуация | что делает hostless |
|---|---|
| прямое соединение работает | предпочитает его для данных; по релеям по-прежнему могут идти служебные сообщения |
| WebRTC не соединяется | использует доступные Nostr-релеи и MQTT-брокеры |
| прямой канал замолчал | по таймауту повторяет отправку неподтверждённых сегментов по доступным путям с учётом окна перегрузки |
| сокет Nostr завис | следит за ответами `OK` и пытается заменить зависший сокет |
| Nostr-релей отказывает или часто ограничивает частоту запросов | может отключить его на время сессии и подключить резервный, если он есть |
| сообщения потеряны, задвоены или пришли не по порядку | в надёжном режиме повторяет отправку, упорядочивает сообщения и убирает дубли в пределах одного соединения с игроком, не между перезапусками |
| игрок перезагрузил страницу | с сохранённым местом TurnMatch проверяет журнал и может запросить недостающие ходы у других игроков |
| одно место открывают в двух вкладках | при наличии Web Locks вторая вкладка получает ошибку `seat-busy` |
| хранилище перестало принимать записи | для постоянного места `match.move()` возвращает `false` и не отправляет ход, который не удалось записать |
| соперник вышел | TurnMatch может получить и проверить итоговую историю из почтового ящика; публикация и получение не гарантированы |
| у соперника другой `app.protocol` | комната не соединяет игроков и сообщает о несовместимости |

## Три вида сессий

| | для чего | как |
|---|---|---|
| **`TurnMatch`** | шахматы, дуэли, крестики-нолики | 2–N мест, детерминированный движок на каждом устройстве, подписанные ходы, журнал до отправки, восстановление, почтовый ящик |
| **`Replica`** | кооперативные поля, общий холст, списки | подписанный лог операций, доставка по порядку для каждого автора, обмен недостающими операциями, общий порядок для одного набора операций, кешированная свёртка |
| **`HostAuthority`** | игры с контролем хоста, общим состоянием и открытыми действиями | хост проверяет каждое действие, гости держат теневую копию и сверяют хеш |

Для общего холста передайте один `code` всем участникам. Если два игрока одновременно закрашивают один пиксель,
порядок получения операций может различаться. Очищайте и перерисовывайте холст в порядке `ordered()`
при каждом `change`, в том числе после локального `push`. Здесь `ctx` — контекст 2D холста 32 × 32.

```js
import { createReplica } from 'hostless';

const inside = (n) => Number.isInteger(n) && n >= 0 && n < 32;
const canvas = await createReplica({
  app: { id: 'paint', protocol: 1 }, code,
  validate: (p) => inside(p?.x) && inside(p.y) && ['red', 'blue'].includes(p.color),
});
function redraw() {
  ctx.clearRect(0, 0, 32, 32);
  for (const { op } of canvas.ordered()) {
    ctx.fillStyle = op.color;
    ctx.fillRect(op.x, op.y, 1, 1);
  }
}
canvas.on('change', redraw);
redraw();
if (!canvas.push({ x: 3, y: 7, color: 'red' })) console.warn('Штрих отклонён');
```

### Сообщения и подтверждения

Для чата достаточно комнаты. Используйте один `app` и `code` у всех участников. Дождитесь подключения:
`broadcast` возвращает число игроков, для которых сообщение попало в очередь на отправку, а не число
игроков, прочитавших его.

```js
import { joinRoom } from 'hostless';

const room = await joinRoom({ app, code });
const chat = room.channel('chat');
chat.on(({ peer, data }) => console.log(peer, data));
const peer = await room.waitForPeer();
if (chat.broadcast('Всем привет!') === 0) console.warn('Сообщение не попало ни в одну очередь');
const receipt = await chat.sendConfirmed(peer.id, 'Сыграем?', { timeoutMs: 3000 });
if (receipt !== 'acked') console.warn('Нет подтверждения:', receipt);
const stats = room.linkStats(peer.id);
if (stats) console.log(stats.queued, stats.retransmits);
```

`chat.sendConfirmed` и `room.sendConfirmed` возвращают `'acked'`, когда транспорт другой стороны
подтвердил все сегменты сообщения. Это не означает, что приложение обработало или сохранило данные.
Другие результаты: `'refused'`, `'disconnected'`, `'closed'`, `'timeout'`, `'aborted'`.
**По таймауту или сигналу `AbortSignal` ожидание прекращается, но отправка из очереди не отменяется.** При повторной
отправке возможен дубль. `linkStats` возвращает снимок счётчиков соединения (`queued` — число
неподтверждённых сегментов, `retransmits` — повторы) или `null`, если соединения нет.

## Прогресс на всех устройствах

В `createDeviceSync` и `createPublicStats` параметр `app` — строка. В комнатах это объект `{ id, protocol }`.
Здесь `save` — документ игры (изначально `{ xp: {} }`), а `persist` обновляет его
и сохраняет изменения. Функция `merge` должна быть коммутативной, ассоциативной и идемпотентной.

```js
import { createDeviceSync, DeviceSync, ledger, deviceId } from 'hostless';

const me = deviceId('my-game');
const sync = createDeviceSync({
  app: 'my-game',
  store: { read: () => save, write: (next) => persist(next) },
  merge: (local, remotes) => ({ xp: remotes.reduce((l, r) => ledger.merge(l, r.xp), local.xp) }),
});
// Только на первом устройстве. На другом передайте исходный ключ или ссылку #sync=KEY.
if (!sync.key && !(await sync.link(DeviceSync.newKey(), null)).ok) throw Error('Could not link');
await persist({ xp: ledger.record(save.xp, me, { xp: 120 }) }); // persist также обновляет save
await sync.syncNow();
```

Проверяйте `sync.status.state` после синхронизации. Берегите ключ: он даёт полный доступ к документу.
У синхронизации и статистики свои списки `relays`, по умолчанию публичные.

**`PublicStats`** позволяет публиковать показатели каждого браузера и суммировать доступные отчёты.
**`checkNetwork()`** проверяет доступность релеев и оценивает шансы на прямое соединение WebRTC.

Зарегистрируйте виджеты без фреймворков через `import 'hostless/ui/register';`:
`<hostless-lobby>` (создать / войти / поделиться), `<hostless-link>`
(прямой канал или релей, пинг), `<hostless-sync>` (связать устройства), `<hostless-netcheck>`.

## Как это устроено

```
 сессии     TurnMatch · Replica · HostAuthority
 комната    подписанные hello, игроки, присутствие, версии, каналы
 link       нумерация / ACK / SACK / RTO / окно перегрузки / фрагментация / сжатие   ← по одному на игрока
 пути       WebRTC (Trystero) · Nostr-релеи · MQTT-брокеры · BroadcastChannel    ← по умолчанию
 крипто     PBKDF2-топики · AES-GCM · Schnorr (BIP-340) · x-only ECDH
```

Из кода и идентификатора приложения выводится публичный топик (по умолчанию 60 000 раундов PBKDF2).
Сообщения hello подписываются и шифруются ключом комнаты; данные между двумя игроками шифруются
парным ключом на основе ECDH. Для hello, ходов TurnMatch и операций Replica используются подписи Schnorr.
При проблемах с прямым каналом link использует доступные резервные пути. Nostr чередует группы релеев
(для данных по умолчанию до двух на отправку), а не рассылает каждый кадр на все релеи.

Подробнее: [архитектура](docs/architecture.md) · [сессии](docs/sessions.md) · [синхронизация и статистика](docs/sync.md) ·
[модель безопасности](docs/security.md) · [тестирование игры](docs/testing.md) · [публичные серверы](docs/endpoints.md) (на английском).

### Проверено в бою

hostless объединяет и укрепляет сетевую часть трёх игр:
[influence-web](https://github.com/NELKIO/influence-web) (многопутевые соединения, замена зависших соединений Nostr, MQTT, комнаты с хостом),
[RU-Fast-Food-Locator-Game](https://github.com/NELKIO/RU-Fast-Food-Locator-Game) (подписанные места, восстанавливаемые
дуэли, почтовый ящик, синхронизация устройств — играли из разных стран через VPN и мобильные сети) и
[hexceed-web](https://github.com/NELKIO/hexceed-web) (кооперативный лог операций). Если исходники локатора доступны локально,
интеграционный тест запускает его движок дуэлей на `TurnMatch` без правок.

## Сравнение

Из коробки, без своего сервера:

| | hostless | Trystero | PeerJS | y-webrtc | хостинги (Playroom, Photon…) |
|---|:-:|:-:|:-:|:-:|:-:|
| без своего сервера | ✅ | ✅ | ⚠️ публичный PeerServer | ⚠️ сигнальный сервер | ❌ бэкенд вендора |
| резервный путь без WebRTC | ✅ релеи | ❌ (TURN опционально) | ❌ | ❌ | ✅ |
| сохранение порядка при смене пути в одном соединении | ✅ | — | — | — | ✅ |
| возобновление матча после перезагрузки | ✅ при сохранении места | ❌ | ❌ | ⚠️ только документ | ⚠️ |
| проверяемые ходы, защита от подделок | ✅ подписи | ❌ | ❌ | ❌ | ⚠️ |
| прогресс между устройствами без аккаунтов | ✅ | ❌ | ❌ | ❌ | ❌ |

Trystero отлично делает своё дело — hostless использует его для WebRTC.

## Качество

- **Модульные и интеграционные тесты** на имитациях сети, релеев и брокеров с ручными часами:
  фаззинг link при потерях до 40 %, дублях и перестановках; генеративная проверка свойств CRDT;
  проверки сессий при сбоях, перезагрузках, подделках и несовпадениях версий.
- **Браузерные сценарии** в двух изолированных профилях Chromium с настоящим WebRTC: прямой канал,
  только Nostr, только MQTT, WebRTC убит посреди матча, перезагрузка посреди матча, итог из почтового
  ящика, кооперативный холст, синхронизация устройств — на локальных серверах в CI и через
  **публичную инфраструктуру** командой `npm run test:live`.
- Регрессионные тесты по итогам независимых ревью проверяют перезагрузки, одновременные изменения и частичные отказы сети.

## Ограничения

- Доступность публичных релеев и хранение данных не гарантированы. Для критически важных
  соединений настройте и проверьте свои серверы.
- По умолчанию `Replica` принимает до 100 000 операций, а в журнале места хранит собственные операции
  и до 5 000 чужих в сумме. Для восстановления недостающих операций нужен участник, у которого они ещё есть.
- Задержки релеев подходят пошаговым и неторопливым играм в реальном времени, но не шутерам.
- Подпись удостоверяет автора хода, но не мешает ему подписать два разных хода.
- Отчёты `PublicStats` открыты, итоги может накрутить кто угодно.
- В `HostAuthority` нет переноса хоста: если страница хоста закрыта, комната его ждёт.

## Разработка

```sh
npm test               # модульные и интеграционные тесты
npm run test:browser   # Chromium × 2, настоящий WebRTC, локальные релеи
npm run test:live      # то же через публичные релеи и брокеры
npm run scan           # перепроверить публичные серверы по умолчанию
npm run demo           # собрать и открыть демо на http://127.0.0.1:4321
```

Пул-реквесты приветствуются — см. [CONTRIBUTING](CONTRIBUTING.md). Работаете с ИИ-агентом? Дайте ему
[AGENTS.md](AGENTS.md) (или [CLAUDE.md](CLAUDE.md) для Claude Code).

<div align="center">

MIT © [NELKIO](https://github.com/NELKIO)

</div>
