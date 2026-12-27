import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isAllowed, INTERVALS, MENU_CITIES, validBudget, type Schedule } from './actions.ts';
import { CITIES, getCity, type City } from './cities.ts';
import type { Db } from './db.ts';
import { isLocked } from './lock.ts';
import { EFFORTS, MODELS, readSettingsFile, resolveBudget, resolveCityKey, resolveEfforts, resolveModels, resolveTopPrice, settingsFile } from './settings.ts';
import { INTERVAL_NAMES, intervalName, parseSchedule, runLock, statusText, when } from './status.ts';
import { escapeHtml, formatTop, splitMessage } from './telegram.ts';
import { TelegramError, type TelegramApi } from './telegram-api.ts';
import { pickTop, topCandidates } from './top.ts';

/**
 * Меню бота — те саме, що вміє плагін SwiftBar, плюс топ на вимогу. Хто натиснув, перевіряє updates.ts (лише власник в
 * особистому чаті). Зміни й запуски — тільки через schedule.sh (actions.ts); налаштування читаються з файлу щоразу.
 */
export interface ChatMessage {
  message_id: number;
  chat: { id: number };
  from?: { id?: number; is_bot?: boolean };
  text?: string;
  caption?: string;
  entities?: { type: string; url?: string }[];
  caption_entities?: { type: string; url?: string }[];
}
export interface ButtonPress {
  id: string;
  from: { id: number };
  data?: string;
  message?: { message_id: number; chat: { id: number } };
}

/** Перша частина callback_data; оцінки 👍/👎 — `v:`. */
export const MENU_PREFIX = 'm:';

interface Button {
  text: string;
  callback_data: string;
}
interface Screen {
  text: string;
  buttons: Button[][];
}
interface Outcome {
  screen?: Screen;
  /** Спливаюче повідомлення; `alert` — вікном, яке треба закрити (відмова). */
  toast?: string;
  alert?: boolean;
  /** Довше за секунду (файли) — уже після відповіді на натискання. */
  after?: () => Promise<void>;
}

/** Виклик, збій якого нічого не змінює. */
export const runSafe = (call: Promise<unknown>) => call.then(() => undefined, () => undefined);

const TOP_PAGE = 10;
const TOP_MAX = 20;
const AWAIT_BUDGET = 'bot:await_budget';
const AWAIT_MS = 10 * 60_000;
/** Між натисканням і появою run.lock минає до хвилини (run.sh чекає на мережу) — друге натискання запустило б ще один процес. */
const STARTED = 'bot:run_started';
const START_GUARD_MS = 60_000;

const KEYS = { top: '🏆 Топ', status: '📊 Стан', run: '▶️ Запустити', settings: '⚙️ Налаштування' };
export const MAIN_KEYBOARD = {
  keyboard: [[{ text: KEYS.top }, { text: KEYS.status }], [{ text: KEYS.run }, { text: KEYS.settings }]],
  resize_keyboard: true, is_persistent: true,
};
export const COMMANDS = [
  { command: 'top', description: 'Топ квартир по місту' },
  { command: 'status', description: 'Стан агента й файли' },
  { command: 'run', description: 'Запустити прогін' },
  { command: 'sync', description: 'Звірити базу з сайтом' },
  { command: 'settings', description: 'Місто, бюджет, розклад, моделі' },
  { command: 'help', description: 'Що я вмію' },
];
export const HELP = `🏠 <b>rent-agent</b>
Нові квартири, підсумки й попередження приходять у цей чат.

🏆 <b>Топ</b> — найкращі квартири міста за останнім прогоном
📊 <b>Стан</b> — що відбувається, лог і shortlist файлами
▶️ <b>Запустити</b> — прогін або звірка з сайтом
⚙️ <b>Налаштування</b> — місто, бюджет, розклад, моделі, effort

🔗 Надішліть посилання на оголошення (bazos, nehnutelnosti, zoznamrealit) — перевірю його.
👍/👎 під оголошеннями — ваші оцінки.

<i>Відповідаю, лише коли Mac увімкнений і не спить.</i>`;

const btn = (text: string, ...data: string[]): Button => ({ text, callback_data: MENU_PREFIX + data.join(':') });
const BACK = [btn('⬅️ Назад', 'set')];
const rows = (buttons: Button[], perRow: number): Button[][] =>
  Array.from({ length: Math.ceil(buttons.length / perRow) }, (_, i) => buttons.slice(i * perRow, (i + 1) * perRow));
const tick = (current: boolean, text: string) => (current ? `✓ ${text}` : text);

const KIND = { text: 'тексту', photo: 'фото' } as const;
type Kind = keyof typeof KIND;
const isKind = (s: string | undefined): s is Kind => s === 'text' || s === 'photo';
const isCity = (s: string | undefined): s is (typeof MENU_CITIES)[number] => (MENU_CITIES as readonly (string | undefined)[]).includes(s);
const effortName = (e: string | undefined) => e ?? 'типовий';
/** Типова межа ціни міста — `cenado` пошуку, як у плагіні. */
const baseBudget = (city: City) => Number(city.bazosQuery.match(/cenado=(\d+)/)?.[1] ?? 0);

/** «1 200 €» → '1200'; не сума в межах → null. */
export function parseBudget(text: string): string | null {
  const amount = text.replace(/€/g, '').replace(/\s/g, '');
  return validBudget(amount) ? amount : null;
}

export interface MenuDeps {
  api: TelegramApi;
  db: Db;
  chatId: string;
  root: string;
  dataDir: string;
  schedule: Schedule;
  now?: () => Date;
}

export class Menu {
  constructor(private o: MenuDeps) {}

  private now = () => this.o.now?.() ?? new Date();
  private file = () => readSettingsFile(settingsFile(this.o.dataDir));
  private running = () => isLocked(runLock(this.o.dataDir));
  private scheduleState = async () => parseSchedule((await this.o.schedule('status')).text);

  /** Команда, кнопка нижньої клавіатури або сума бюджету. */
  async message(text: string) {
    const t = text.trim();
    const command = t.match(/^\/(\w+)(?:@\w+)?(?:\s|$)/)?.[1] ?? Object.entries(KEYS).find(([, label]) => label === t)?.[0];
    if (!command) return this.freeText(t);
    this.cancelAwait();
    switch (command) {
      case 'top': return this.send(this.topCities());
      case 'status': return this.send(await this.status());
      case 'run': return this.send(this.runScreen());
      case 'sync': return this.send(this.syncScreen());
      case 'settings': return this.send(await this.settings());
      default: return this.hello();
    }
  }

  /** Довідка разом із нижньою клавіатурою. */
  async hello() {
    await this.o.api('sendMessage', { chat_id: this.o.chatId, text: HELP, parse_mode: 'HTML', reply_markup: MAIN_KEYBOARD });
  }

  async press(q: ButtonPress) {
    let out: Outcome;
    try {
      out = await this.route((q.data ?? '').slice(MENU_PREFIX.length).split(':'));
    } catch (err) {
      out = { toast: `Не вдалося: ${(err as Error).message}`, alert: true };
    }
    // Запізніле підтвердження (понад кілька хвилин, Mac спав) Telegram відхиляє — результат усе одно видно в повідомленні
    await runSafe(this.o.api('answerCallbackQuery', { callback_query_id: q.id, ...(out.toast ? { text: out.toast.slice(0, 200), show_alert: !!out.alert } : {}) }));
    if (out.screen && q.message) await this.edit(q.message.message_id, out.screen);
    await out.after?.();
  }

  private async route([page, a, b]: string[]): Promise<Outcome> {
    this.cancelAwait();
    switch (page) {
      case 'top': return { screen: isCity(a) ? await this.top(CITIES[a], b === '1' ? 1 : 0) : this.topCities() };
      case 'st': return { screen: await this.status() };
      case 'log': return this.document(join(this.o.dataDir, 'logs', `${this.now().toLocaleDateString('sv-SE')}.log`), 'Лога за сьогодні ще немає');
      case 'sl': return this.document(join(this.o.root, 'shortlist.md'), 'Shortlist ще порожній');
      case 'run': return { screen: this.runScreen() };
      case 'go': return this.start(a);
      case 'set': return { screen: await this.settings() };
      case 'city': return a ? this.change(['city', a], async () => this.cityScreen()) : { screen: this.cityScreen() };
      case 'bud': return this.budget(a, b);
      case 'sch': return a ? this.changeSchedule(a) : { screen: await this.scheduleScreen() };
      case 'mod':
      case 'eff': {
        if (!isKind(a)) break;
        const screen = () => (page === 'mod' ? this.modelScreen(a) : this.effortScreen(a));
        return b ? this.change([page === 'mod' ? 'model' : 'effort', a, b], async () => screen()) : { screen: screen() };
      }
    }
    return { toast: 'Ця кнопка вже не діє — відкрийте меню знову' };
  }

  // --- Дії ---

  /** Зміна налаштування: відповідь schedule.sh — у спливаючому повідомленні, меню перемальовується з новим ✓. */
  private async change(args: string[], screen: () => Promise<Screen>): Promise<Outcome> {
    if (!isAllowed(args)) return { toast: 'Ця кнопка вже не діє — відкрийте меню знову' };
    const { ok, text } = await this.o.schedule(...args);
    return { screen: await screen(), toast: text, alert: !ok };
  }

  private async changeSchedule(value: string): Promise<Outcome> {
    // Перезавантаження агента вбило б плановий прогін. schedule.sh interval перевіряє це сам, disable — ні
    if (this.running() || (await this.scheduleState()).jobRunning) {
      return { toast: 'Зараз іде прогін — змініть розклад після його завершення', alert: true, screen: await this.scheduleScreen() };
    }
    return this.change(value === 'off' ? ['disable'] : ['interval', value], () => this.scheduleScreen());
  }

  private async start(what: string | undefined): Promise<Outcome> {
    if (what !== 'run' && what !== 'sync') return { toast: 'Ця кнопка вже не діє — відкрийте меню знову' };
    const started = Number(this.o.db.getMeta(STARTED) ?? 0);
    if (this.running() || this.now().getTime() - started < START_GUARD_MS) return { toast: '⏳ Прогін уже йде', alert: true, screen: this.runScreen() };
    this.o.db.setMeta(STARTED, String(this.now().getTime()));
    const { ok, text } = await this.o.schedule(what === 'run' ? 'run-now' : 'sync');
    if (!ok) {
      this.o.db.setMeta(STARTED, '0');
      return { toast: text, alert: true, screen: this.runScreen() };
    }
    const name = what === 'run' ? 'Прогін' : 'Звірку';
    return {
      toast: 'Запущено',
      screen: { text: `▶️ <b>${name} запущено · ${escapeHtml(this.city().name)}</b>\nПідсумок прийде сюди, щойно все завершиться (зазвичай кілька хвилин).`, buttons: [[btn('📊 Стан', 'st')]] },
    };
  }

  private async budget(cityKey: string | undefined, value: string | undefined): Promise<Outcome> {
    const key = isCity(cityKey) ? cityKey : this.city().key;
    if (!isCity(key)) return { toast: 'Для цього міста бюджет змінюється лише на Mac', alert: true };
    if (value === undefined) return { screen: this.budgetScreen(key) };
    if (value !== 'ask') return this.change(['budget', key, value], async () => this.budgetScreen(key));
    this.o.db.setMeta(AWAIT_BUDGET, JSON.stringify({ city: key, until: this.now().getTime() + AWAIT_MS }));
    return { screen: { text: `✏️ <b>Бюджет · ${escapeHtml(CITIES[key].name)}</b>\nНапишіть суму «до» за місяць, € — ціле число від 100 до 10000.`, buttons: [[btn('✖️ Скасувати', 'bud', key)]] } };
  }

  private cancelAwait() {
    if (this.o.db.getMeta(AWAIT_BUDGET)) this.o.db.setMeta(AWAIT_BUDGET, '');
  }

  private async freeText(text: string) {
    const raw = this.o.db.getMeta(AWAIT_BUDGET);
    const wait = raw ? (JSON.parse(raw) as { city: string; until: number }) : null;
    if (!wait || wait.until < this.now().getTime() || !isCity(wait.city)) {
      this.cancelAwait();
      return this.plain('Не зрозумів 🤷 Скористайтесь кнопками внизу або /help. Посилання на оголошення теж можна надіслати.', { reply_markup: MAIN_KEYBOARD });
    }
    const amount = parseBudget(text);
    if (!amount) return this.plain('Потрібне ціле число від 100 до 10000, наприклад 750. Спробуйте ще раз.');
    this.cancelAwait();
    const { ok, text: answer } = await this.o.schedule('budget', wait.city, amount);
    if (!ok) return this.plain(`❌ ${answer}`);
    await this.send(this.budgetScreen(wait.city, `✅ ${answer}`));
  }

  private document(path: string, missing: string): Outcome {
    if (!existsSync(path) || statSync(path).size === 0) return { toast: missing };
    return {
      toast: 'Надсилаю файл',
      after: async () => {
        const form = new FormData();
        form.append('chat_id', this.o.chatId);
        form.append('document', new Blob([readFileSync(path)], { type: 'text/plain' }), path.split('/').at(-1)!);
        await this.o.api('sendDocument', form, { timeoutMs: 60_000 }).catch((err: Error) => this.plain(`❌ Файл не надіслано: ${err.message}`));
      },
    };
  }

  // --- Екрани ---

  private city = (): City => getCity(resolveCityKey({ env: {}, file: this.file() }, () => {}));

  private topCities(): Screen {
    const current = this.city().key;
    return { text: '🏆 <b>Топ квартир</b>\nОберіть місто:', buttons: [MENU_CITIES.map((k) => btn(tick(k === current, CITIES[k].name), 'top', k))] };
  }

  /** Лише БД: на сайти не ходить і `top:seen` не чіпає (інакше в підсумку прогону зникли б позначки NEW). */
  private async top(city: City, page: 0 | 1): Promise<Screen> {
    const back = btn('⬅️ Міста', 'top');
    const run = this.o.db.lastFullRun(city.name);
    if (!run) {
      return {
        text: `🏆 <b>${escapeHtml(city.name)}</b>: прогонів ще не було, тож показати нічого.\nОберіть це місто в налаштуваннях і запустіть прогін.`,
        buttons: [[btn('📍 Обрати місто', 'city'), btn('▶️ Запустити', 'run')], [back]],
      };
    }
    const priceMax = resolveTopPrice(resolveBudget(city.key, this.file(), () => {}));
    const all = await pickTop(topCandidates(this.o.db, city.name, run.started_at, priceMax), TOP_MAX);
    const asOf = when(run.started_at, this.now());
    const offset = page * TOP_PAGE;
    const items = all.slice(offset, offset + TOP_PAGE);
    const again = btn('🔄 Оновити', 'top', city.key, String(page));
    if (!items.length) return { text: `🏆 <b>${escapeHtml(city.name)}</b>: підхожих квартир до ${priceMax} € немає (станом на ${asOf}).`, buttons: [[again, back]] };
    const other = page ? [btn('◀️ Місця 1–10', 'top', city.key, '0')] : all.length > TOP_PAGE ? [btn(`Показати ще ${all.length - TOP_PAGE} ▶️`, 'top', city.key, '1')] : [];
    return { text: formatTop(items, undefined, { city: city.name, priceMax, asOf, offset }), buttons: [...(other.length ? [other] : []), [again, back]] };
  }

  private async status(): Promise<Screen> {
    return {
      text: statusText(this.o.db, this.city(), await this.scheduleState(), this.o.dataDir, this.now()),
      buttons: [[btn('🔄 Оновити', 'st')], [btn('📄 Лог за сьогодні', 'log'), btn('⭐ Shortlist', 'sl')]],
    };
  }

  private runScreen(): Screen {
    const busy = this.running() ? '\n⏳ Прогін уже йде — новий можна запустити після його завершення.' : '';
    return {
      text: `▶️ <b>Запуск · ${escapeHtml(this.city().name)}</b>\nПрогін шукає нові оголошення й витрачає ліміт підписки Claude. Звірка — це прогін плюс видалення з бази оголошень, яких уже немає на сайті.${busy}`,
      buttons: [[btn('▶️ Запустити зараз', 'go', 'run')], [btn('🧹 Звірити з сайтом', 'go', 'sync')]],
    };
  }

  private syncScreen(): Screen {
    const { text } = this.runScreen();
    return { text, buttons: [[btn('🧹 Звірити з сайтом', 'go', 'sync')]] };
  }

  private budgetLine(city: City): string {
    const own = resolveBudget(city.key, this.file(), () => {});
    return own === undefined ? `до ${baseBudget(city)} € (типовий)` : `до ${own} €`;
  }

  private async settings(): Promise<Screen> {
    const file = this.file();
    const city = this.city();
    const quiet = () => {};
    const models = resolveModels({ env: {}, file }, quiet);
    const efforts = resolveEfforts({ env: {}, file }, quiet);
    const sch = await this.scheduleState();
    // Значення з .env мовчки перекривають вибір тут — кажемо про це
    const shadowed: string[] = [];
    const warn = (msg: string) => msg.includes('перекриває') && shadowed.push(`⚠️ ${escapeHtml(msg)}`);
    resolveModels({ file }, warn);
    resolveEfforts({ file }, warn);
    resolveCityKey({ file }, warn);
    return {
      text: [
        '⚙️ <b>Налаштування</b> (діють з наступного прогону)',
        `📍 Місто: ${escapeHtml(city.name)}`,
        `💶 Бюджет: ${this.budgetLine(city)}`,
        `🗓 Розклад: ${sch.state === 'on' && sch.intervalMin ? intervalName(sch.intervalMin) : 'вимкнено'}`,
        `📝 Текст: ${models.text} · effort ${effortName(efforts.text)}`,
        `📷 Фото: ${models.photo} · effort ${effortName(efforts.photo)}`,
        ...shadowed,
      ].join('\n'),
      buttons: [
        [btn('📍 Місто', 'city'), btn('💶 Бюджет', 'bud')],
        [btn('🗓 Розклад', 'sch')],
        [btn('📝 Модель тексту', 'mod', 'text'), btn('📷 Модель фото', 'mod', 'photo')],
        [btn('📝 Effort тексту', 'eff', 'text'), btn('📷 Effort фото', 'eff', 'photo')],
      ],
    };
  }

  private cityScreen(): Screen {
    const { key, name } = this.city();
    return {
      text: `📍 <b>Місто: ${escapeHtml(name)}</b>\nДіє з наступного прогону.`,
      buttons: [MENU_CITIES.map((k) => btn(tick(k === key, CITIES[k].name), 'city', k)), BACK],
    };
  }

  private budgetScreen(key: string, note?: string): Screen {
    const city = CITIES[key];
    const own = resolveBudget(key, this.file(), () => {});
    const amounts = [500, 600, 700, 750, 800, 900, 1000, 1200];
    return {
      text: `${note ? `${escapeHtml(note)}\n\n` : ''}💶 <b>Бюджет · ${escapeHtml(city.name)}: ${this.budgetLine(city)}</b>\nУ кожного міста свій; діє з наступного прогону.`,
      buttons: [
        ...rows(amounts.map((a) => btn(tick(a === own, `${a} €`), 'bud', key, String(a))), 4),
        [btn('✏️ Інша сума', 'bud', key, 'ask'), btn(tick(own === undefined, `Типовий (${baseBudget(city)} €)`), 'bud', key, 'default')],
        MENU_CITIES.filter((k) => k !== key).map((k) => btn(`📍 ${CITIES[k].name}`, 'bud', k)),
        BACK,
      ],
    };
  }

  private async scheduleScreen(): Promise<Screen> {
    const { state, intervalMin } = await this.scheduleState();
    const current = state === 'on' && intervalMin ? String(intervalMin) : 'off';
    return {
      text: `🗓 <b>Розклад: ${current === 'off' ? 'вимкнено' : intervalName(intervalMin!)}</b>\nЗміна не запускає прогін: перший буде через обраний інтервал.`,
      buttons: [
        ...rows(INTERVALS.map((m) => btn(tick(m === current, INTERVAL_NAMES[m]), 'sch', m)), 2),
        [btn(tick(current === 'off', 'вимкнено'), 'sch', 'off')], BACK,
      ],
    };
  }

  private modelScreen(kind: Kind): Screen {
    const current = resolveModels({ env: {}, file: this.file() }, () => {})[kind];
    return {
      text: `🤖 <b>Модель ${KIND[kind]}: ${current}</b>\nopus витрачає ліміт підписки найшвидше, haiku — найповільніше.`,
      buttons: [MODELS.map((m) => btn(tick(m === current, m), 'mod', kind, m)), BACK],
    };
  }

  private effortScreen(kind: Kind): Screen {
    const current = resolveEfforts({ env: {}, file: this.file() }, () => {})[kind];
    return {
      text: `🎚 <b>Effort ${KIND[kind]}: ${effortName(current)}</b>\nАналіз іде без роздумів, тож на витрати майже не впливає.`,
      buttons: [
        ...rows(EFFORTS.map((e) => btn(tick(e === current, e), 'eff', kind, e)), 3),
        ...(kind === 'photo' ? [[btn(tick(current === undefined, 'типовий (обирає Claude CLI)'), 'eff', kind, 'default')]] : []), BACK,
      ],
    };
  }

  // --- Надсилання ---

  private plain(text: string, extra: Record<string, unknown> = {}) {
    return this.o.api('sendMessage', { chat_id: this.o.chatId, text, ...extra }).then(() => undefined);
  }

  private body = (text: string, buttons: Button[][]) => ({
    chat_id: this.o.chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: buttons },
  });

  private async send({ text, buttons }: Screen) {
    // Кнопки — під останньою частиною; довшим за ліміт буває лише топ
    const parts = splitMessage(text);
    for (const [i, part] of parts.entries()) await this.o.api('sendMessage', this.body(part, i === parts.length - 1 ? buttons : []));
  }

  private async edit(messageId: number, screen: Screen) {
    const [first, ...rest] = splitMessage(screen.text);
    try {
      await this.o.api('editMessageText', { ...this.body(first, rest.length ? [] : screen.buttons), message_id: messageId });
    } catch (err) {
      if (!(err instanceof TelegramError) || err.status !== 400) throw err;
      if (/not modified/i.test(err.message)) return;
      // Повідомлення видалили або воно вже не редагується
      return this.send(screen);
    }
    if (rest.length) await this.send({ text: rest.join('\n\n'), buttons: screen.buttons });
  }
}
