import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from './http.ts';
import type { PhotoResult, TextResult } from './analyze/schemas.ts';
import type { ListingRow, PricePoint } from './db.ts';

const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;
const NETWORK_RETRIES = 3;
/** Скільки сумарно одне повідомлення чекає на паузи Telegram (429); довше — помилка, дошлемо наступного запуску. */
const MAX_FLOOD_WAIT_MS = 15 * 60_000;

/** Кнопки 👍/👎 під оголошенням: ключ `source:id` і короткий підпис, щоб було видно, що саме оцінюють. */
export interface VoteTarget {
  key: string;
  label: string;
}

export interface Notifier {
  /** Без фото — звичайним повідомленням. `replyTo` — ID повідомлення, на яке це відповідь (посилання з чату). */
  sendListing(caption: string, photoPaths: string[], vote?: VoteTarget, replyTo?: number): Promise<void>;
  /** html: true — parse_mode HTML (текст має бути екранований через escapeHtml). */
  sendMessage(text: string, opts?: { html?: boolean; replyTo?: number }): Promise<void>;
}

/** Повідомлення могли вже видалити — тоді шлемо без прив'язки. */
const replyParams = (id: number) => ({ message_id: id, allow_sending_without_reply: true });

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+([.,]\d+)?$/.test(v.trim())) return Number(v.replace(',', '.'));
  return null;
};
const short = (s: string, n = 110) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function priceLine(row: ListingRow, ex: TextResult['extracted']): string {
  const rent = num(ex.rent_eur) ?? row.price;
  const energies = num(ex.energies_eur);
  const total = num(ex.total_monthly_eur);
  if (rent === null) return row.price_text || 'ціна ?';
  if (energies === 0) return `${rent} € з енергіями`;
  if (energies !== null) return `${rent} € + ${energies} € = ${total ?? rent + energies} €`;
  if (total !== null && total !== rent) return `${rent} € → разом ${total} €`;
  if (total === rent) return `${rent} € з енергіями`;
  return `${rent} € + енергії ?`;
}

type Extracted = TextResult['extracted'];
const NA = 'не вказано';

/** callback_data — до 64 байтів: `v:1:bazos:198257184` (1 — 👍, -1 — 👎). */
export const voteKeyboard = (key: string, counts = { up: 0, down: 0 }) => ({
  inline_keyboard: [
    [
      { text: `👍 Подобається${counts.up ? ` · ${counts.up}` : ''}`, callback_data: `v:1:${key}` },
      { text: `👎 Не те${counts.down ? ` · ${counts.down}` : ''}`, callback_data: `v:-1:${key}` },
    ],
  ],
});

export function parseVote(data: string | undefined): { vote: 1 | -1; source: string; id: string } | null {
  const m = data?.match(/^v:(1|-1):([\w-]+):([\w-]+)$/);
  return m ? { vote: Number(m[1]) as 1 | -1, source: m[2], id: m[3] } : null;
}

/**
 * «🔻 Ціна: 700 → 650 → 600 € за 21 дн.» — останні чотири ціни й час між першою та останньою з них; null — змін не було.
 * 🔻 — подешевшало проти першої показаної, 🔺 — подорожчало.
 */
export function priceTrail(history: PricePoint[] = []): string | null {
  if (history.length < 2) return null;
  const shown = history.slice(-4);
  const [first, last] = [shown[0], shown.at(-1)!];
  const days = Math.round((Date.parse(last.at) - Date.parse(first.at)) / 86_400_000);
  const icon = last.price < first.price ? '🔻' : last.price > first.price ? '🔺' : '↔️';
  return `${icon} Ціна: ${history.length > shown.length ? '… → ' : ''}${shown.map((p) => p.price).join(' → ')} €${days > 0 ? ` за ${days} дн.` : ''}`;
}

/** true / false / null з того, що повернула модель (буває рядок замість boolean). */
const bool = (v: unknown): boolean | null => {
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'string') return null;
  if (/^(true|yes|так|є|áno|ano)$/i.test(v.trim())) return true;
  if (/^(false|no|ні|немає|nie)$/i.test(v.trim())) return false;
  return null;
};
const str = (v: unknown, n = 60): string | null => {
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && !/^(null|n\/a|не вказано)$/i.test(t) ? short(t, n) : null;
};
/**
 * Дата заїзду: «2027-01-11», «20.1.2027», «з 15.12.2026» → «11.01.2027»; сьогоднішня чи минула → «одразу».
 * Усе інше («січень 2027», «1.3.2027, за домовленістю раніше») лишається словами моделі.
 */
export function moveIn(v: unknown, n: number, now = new Date()): string | null {
  const text = str(v, n);
  const m = text?.match(/^(?:(?<y>\d{4})-(?<m>\d\d)-(?<d>\d\d)|(?:з )?(?<d2>\d{1,2})\. ?(?<m2>\d{1,2})\. ?(?<y2>\d{4}))$/)?.groups;
  if (!m) return text;
  const [year, month, day] = [m.y ?? m.y2, m.m ?? m.m2, m.d ?? m.d2].map((p) => p.padStart(2, '0'));
  return `${year}-${month}-${day}` <= now.toLocaleDateString('sv-SE') ? 'одразу' : `${day}.${month}.${year}`;
}
const yesNo = (v: unknown) => ({ true: 'є', false: 'немає', null: NA })[String(bool(v)) as 'true' | 'false' | 'null'];
const FURNISHED: Record<string, string> = { yes: 'повністю', partly: 'частково', no: 'без меблів' };
const LANDLORD: Record<string, string> = { owner: 'власник', agency: 'агенція' };

type Seen = PhotoResult['seen'];
type SeenKey = keyof NonNullable<Seen>;
/** Текст про це мовчить (null), але на фото чітко видно. Якщо текст каже так/ні — вірити тексту. */
const seenOnly = (ex: Extracted, seen: Seen, key: SeenKey): boolean => bool(ex[key]) === null && bool(seen?.[key]) === true;
/** Є за текстом або видно на фото. */
const has = (ex: Extracted, seen: Seen, key: SeenKey): boolean => bool(ex[key]) === true || seenOnly(ex, seen, key);
const yesNoSeen = (ex: Extracted, seen: Seen, key: SeenKey) => (seenOnly(ex, seen, key) ? 'є (на фото)' : yesNo(ex[key]));

/** Посудомийка згадана в тексті або видна на фото. */
export const hasDishwasher = (ex: Extracted, seen?: Seen): boolean => has(ex, seen, 'dishwasher');
/** Модель побачила в заголовку чи тексті, що квартира зарезервована; у старих записах поля немає. */
export const isReserved = (ex: Extracted): boolean => bool(ex.reserved) === true;
const RESERVED = '🔒 зарезервовано';
/** Підлогове опалення згадане в тексті. */
export const hasFloorHeating = (ex: Extracted): boolean => bool(ex.floor_heating) === true;

/**
 * Структурований блок фактів для підпису. Основні пункти показуються завжди («не вказано», якщо в тексті немає;
 * посудомийка, пральна, кондиціонер і балкон — «є (на фото)», якщо текст мовчить, а на фото видно),
 * другорядні (тварини, хто здає, історія ціни) — лише коли відомі.
 */
export function factLines(row: ListingRow, ex: Extracted, seen?: Seen, history?: PricePoint[]): string[] {
  const rooms = num(ex.rooms);
  const area = num(ex.area_m2);
  const title = [rooms !== null ? `${rooms}-кімн.` : short(row.title, 60), area !== null ? `${area} м²` : null, str(ex.district_or_street, 70)]
    .filter(Boolean)
    .join(' · ');
  const deposit = num(ex.deposit_eur);
  const floor = str(ex.floor, 20);
  const elevator = bool(ex.elevator);
  const floorLine = [floor ?? NA, elevator === true ? 'ліфт є' : elevator === false ? 'без ліфта' : null].filter(Boolean).join(', ');
  const furnished = str(ex.furnished);
  const pets = str(ex.pets);
  const landlord = str(ex.landlord_type);
  // «16.10. 2026» з bazos → «16.10.2026»
  const posted = row.posted_date?.replace(/\s+/g, '') || null;

  return [
    `📍 ${row.city}`,
    isReserved(ex) ? RESERVED : null,
    `🏠 ${title}`,
    posted ? `🗓 На сайті з ${posted}` : null,
    `💶 ${priceLine(row, ex)}`,
    priceTrail(history),
    `💰 Застава: ${deposit !== null ? `${deposit} €` : NA}`,
    `📅 Заїзд: ${moveIn(ex.available_from, 30) ?? NA} · термін: ${str(ex.min_term, 30) ?? NA}`,
    `🔥 Опалення: ${str(ex.heating) ?? NA}`,
    `♨️ Підлогове опалення: ${yesNo(ex.floor_heating)}`,
    `🍽 Посудомийка: ${yesNoSeen(ex, seen, 'dishwasher')}`,
    `🧺 Пральна машина: ${yesNoSeen(ex, seen, 'washing_machine')}`,
    `🛋 Меблі: ${(furnished && FURNISHED[furnished]) ?? furnished ?? NA}`,
    `❄️ Кондиціонер: ${yesNoSeen(ex, seen, 'air_conditioning')}`,
    `🌿 Балкон: ${yesNoSeen(ex, seen, 'balcony')}`,
    `🏢 Поверх: ${floorLine}`,
    `🚗 Паркування: ${str(ex.parking) ?? NA}`,
    pets ? `🐾 Тварини: ${pets}` : null,
    landlord ? `👤 Здає: ${LANDLORD[landlord] ?? landlord}` : null,
  ].filter((l): l is string => l !== null);
}

/** Окремим рядком, а не серед мінусів: їх показуємо лише три, і попередження могло б не вміститись. */
const aiPhotosLine = (p: PhotoResult): string | null =>
  p.ai_photos === 'yes' ? '🤖 Фото: схоже, згенеровані або домальовані ШІ' : p.ai_photos === 'maybe' ? '🤖 Фото: можливо, оброблені ШІ' : null;

/** Для відповіді на посилання з чату: чим не за критеріями (порожньо — підходить) і примітки. */
export interface CheckInfo {
  mismatches: string[];
  notes: string[];
}

export function buildCaption(row: ListingRow, text: TextResult, photo: PhotoResult | null, history?: PricePoint[], check?: CheckInfo): string {
  const facts = [...factLines(row, text.extracted, photo?.seen, history), photo && aiPhotosLine(photo)].filter(Boolean).join('\n');
  const bad = check?.mismatches ?? [];
  const head = check
    ? [bad.length ? `❌ Не за критеріями:\n${bad.slice(0, 4).map((m) => `• ${short(m, 100)}`).join('\n')}` : photo ? '✅ За критеріями' : null, ...check.notes].filter(Boolean).join('\n')
    : '';

  // Уже сказане в «Не за критеріями» не повторюємо
  const fresh = (r: string) => !bad.includes(r) && !(bad.length && r.startsWith('Не виконано: '));
  const pros = text.reasons.filter(fresh).slice(0, 3).map((r) => short(r, 90));
  const cons = [...text.red_flags, ...(photo?.red_flags ?? [])].filter(fresh).slice(0, 3).map((r) => short(r, 90));

  let scores = `⭐ Текст ${text.score}/10 · Фото ${photo ? `${photo.score}/10` : '—'}`;
  // Є історія — зміна ціни вже показана в блоці фактів
  if (!priceTrail(history) && row.price_changed && row.price_prev !== null && row.price !== null && row.price < row.price_prev) {
    scores += ` · 🔻 ${row.price_prev} → ${row.price} €`;
  }

  const list = (icon: string, items: string[]) => (items.length ? items.map((i) => `${icon} ${i}`).join('\n') : null);
  const build = (withSummary: boolean, items: number) =>
    [
      head,
      facts,
      withSummary ? `📝 ${text.summary_uk}` : null,
      // У відхиленого `reasons` — упереміш плюси й причини відмови, тож без ✅
      [list(text.verdict === 'no' ? '•' : '✅', pros.slice(0, items)), list('⚠️', cons.slice(0, items))].filter(Boolean).join('\n') || null,
      scores,
      row.url,
    ]
      .filter(Boolean)
      .join('\n\n');

  // Факти лишаються завжди; скорочуємо опис і плюси/мінуси, доки не вліземо в ліміт підпису
  for (const [withSummary, items] of [[true, 3], [false, 3], [false, 2], [false, 1], [false, 0]] as const) {
    const c = build(withSummary, items);
    if (c.length <= CAPTION_LIMIT) return c;
  }
  const top = head ? `${head}\n\n` : '';
  return `${top}${short(facts, CAPTION_LIMIT - top.length - row.url.length - 2)}\n\n${row.url}`;
}

/** Номери найкращих фото від Claude → шляхи до файлів (до 5 шт.). */
export function pickPhotos(dir: string, files: string[], best: number[] | undefined): string[] {
  const chosen = (best ?? []).filter((n) => n >= 1 && n <= files.length).map((n) => files[n - 1]);
  const unique = [...new Set([...chosen, ...files])].slice(0, 5);
  return unique.map((f) => join(dir, f));
}

export class TelegramNotifier implements Notifier {
  /** Усі виклики — по одному: альбоми, надіслані одночасно, разом впираються в ліміт і витрачають спроби. */
  private queue: Promise<unknown> = Promise.resolve();
  /** До якого часу Telegram просив нічого не слати (retry_after) — спільно для всієї черги. */
  private pausedUntil = 0;

  /** `onMigrate` — група стала супергрупою: новий ID треба запам'ятати, старий більше не діє. */
  constructor(private token: string, private chatId: string, private onMigrate?: (newId: string) => void) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async send(method: string, body: FormData | Record<string, unknown>): Promise<unknown> {
    let flooded = 0;
    for (let attempt = 1; ; attempt++) {
      const pause = this.pausedUntil - Date.now();
      if (pause > 0) {
        flooded += pause;
        if (flooded > MAX_FLOOD_WAIT_MS) throw new Error(`Telegram ${method}: 429, просить зачекати ще ${Math.ceil(pause / 1000)} с`);
        await sleep(pause);
      }
      let res: Response;
      try {
        res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
          method: 'POST',
          body: body instanceof FormData ? body : JSON.stringify(body),
          headers: body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        // Мережа ще не піднялась (напр., після сну Mac) — чекаємо й пробуємо знову
        if (attempt < NETWORK_RETRIES) {
          await sleep(attempt * 10_000);
          continue;
        }
        throw err;
      }
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number; migrate_to_chat_id?: number } };
      if (json.ok) return json.result;
      const migrated = json.parameters?.migrate_to_chat_id;
      if (migrated && String(migrated) !== this.chatId) {
        this.chatId = String(migrated);
        this.onMigrate?.(this.chatId);
      }
      const sentTo = body instanceof FormData ? body.get('chat_id') : body.chat_id;
      if (migrated && sentTo !== this.chatId) {
        // Повідомлення, на яке відповідаємо, лишилось у старій групі — у новій цей номер нічого не означає
        if (body instanceof FormData) {
          body.set('chat_id', this.chatId);
          body.delete('reply_parameters');
        } else {
          const { reply_parameters: _, ...rest } = body;
          body = { ...rest, chat_id: this.chatId };
        }
        attempt--;
        continue;
      }
      if (res.status === 429) {
        // Не вина повідомлення: спробу не рахуємо, пауза діє і для наступних у черзі
        this.pausedUntil = Date.now() + ((json.parameters?.retry_after ?? 5) + 1) * 1000;
        attempt--;
        continue;
      }
      // IMAGE_PROCESS_FAILED — збій на боці Telegram: ті самі фото вдруге проходять (2026-12-12), а чекати наступного прогону — до доби й довше
      if ((res.status >= 500 || json.description?.includes('IMAGE_PROCESS_FAILED')) && attempt < NETWORK_RETRIES) {
        await sleep(attempt * 10_000);
        continue;
      }
      throw new Error(`Telegram ${method}: ${res.status} ${json.description ?? ''}`);
    }
  }

  async sendListing(caption: string, photoPaths: string[], vote?: VoteTarget, replyTo?: number) {
    const buttons = vote && Buffer.byteLength(`v:-1:${vote.key}`) <= 64 ? vote : undefined;
    if (photoPaths.length === 0) {
      // Порожній альбом Telegram не приймає; звичайне повідомлення може мати кнопки саме
      await this.enqueue(() =>
        this.send('sendMessage', {
          chat_id: this.chatId, text: caption, disable_web_page_preview: true,
          ...(buttons ? { reply_markup: voteKeyboard(buttons.key) } : {}), ...(replyTo ? { reply_parameters: replyParams(replyTo) } : {}),
        }),
      );
      return;
    }
    const form = new FormData();
    form.append('chat_id', this.chatId);
    if (replyTo) form.append('reply_parameters', JSON.stringify(replyParams(replyTo)));
    const media = photoPaths.map((p, i) => {
      form.append(`p${i}`, new Blob([readFileSync(p)], { type: 'image/jpeg' }), `p${i}.jpg`);
      return { type: 'photo', media: `attach://p${i}`, ...(i === 0 ? { caption } : {}) };
    });
    form.append('media', JSON.stringify(media));
    // Альбом і його кнопки — одне завдання черги: інакше між ними встали б альбоми інших оголошень
    await this.enqueue(async () => {
      const album = (await this.send('sendMediaGroup', form)) as { message_id?: number }[] | undefined;
      if (buttons) await this.sendButtons(buttons, album?.[0]?.message_id);
    });
  }

  private async sendButtons(vote: VoteTarget, replyTo: number | undefined) {
    // Альбом кнопок мати не може — вони в короткій відповіді на нього. Оголошення вже доставлене, тож збій тут не помилка:
    // інакше наступний запуск надіслав би альбом удруге
    try {
      await this.send('sendMessage', {
        chat_id: this.chatId, text: vote.label, disable_notification: true, reply_markup: voteKeyboard(vote.key),
        ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {}),
      });
    } catch (err) {
      console.warn(`кнопки 👍/👎 для ${vote.key} не надіслано: ${(err as Error).message}`);
    }
  }

  async sendMessage(text: string, opts: { html?: boolean; replyTo?: number } = {}) {
    await this.enqueue(() =>
      this.send('sendMessage', {
        chat_id: this.chatId, text, disable_web_page_preview: true, ...(opts.html ? { parse_mode: 'HTML' } : {}),
        ...(opts.replyTo ? { reply_parameters: replyParams(opts.replyTo) } : {}),
      }),
    );
  }
}

/** --dry-run: усе в консоль. */
export class ConsoleNotifier implements Notifier {
  async sendListing(caption: string, photoPaths: string[], vote?: VoteTarget) {
    console.log(`\n──── [dry-run] Telegram ────\n${caption}\nФото: ${photoPaths.join(', ')}\n${vote ? `[👍 | 👎] ${vote.label}\n` : ''}────────────────────────────\n`);
  }
  async sendMessage(text: string, _opts?: { html?: boolean }) {
    console.log(`\n──── [dry-run] Telegram ────\n${text}\n────────────────────────────\n`);
  }
}

export interface RankedListing {
  row: ListingRow;
  text: TextResult;
  photo: PhotoResult;
  history?: PricePoint[];
}

/** Відповідність вимогам без ціни; для старих записів без fit_score — звичайна оцінка тексту. */
const fit = (t: TextResult) => t.fit_score ?? t.score;

/** Посудомийка бажана, але не обов'язкова: +2 до суми «вимоги + фото» (діапазон 2–24 з усіма бонусами). */
export const DISHWASHER_BONUS = 2;
/** Підлогове опалення — так само бажане: +2. */
export const FLOOR_HEATING_BONUS = 2;

/** Бал для топу: відповідність вимогам (без ціни) + фото + бонуси за посудомийку і підлогове опалення. */
export const topScore = ({ text, photo }: RankedListing) =>
  fit(text) + photo.score + (hasDishwasher(text.extracted, photo.seen) ? DISHWASHER_BONUS : 0) +
  (hasFloorHeating(text.extracted) ? FLOOR_HEATING_BONUS : 0);

/** Зарезервовані — після всіх вільних, незалежно від балів. */
export function rankTop(items: RankedListing[], n: number): RankedListing[] {
  return [...items]
    .sort((a, b) => Number(isReserved(a.text.extracted)) - Number(isReserved(b.text.extracted)) || topScore(b) - topScore(a) || b.photo.score - a.photo.score || b.text.score - a.text.score)
    .slice(0, n);
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function monthlySums(row: ListingRow, ex: Extracted) {
  const rent = num(ex.rent_eur) ?? row.price;
  const energies = num(ex.energies_eur);
  return { rent, total: num(ex.total_monthly_eur) ?? (rent !== null && energies !== null ? rent + energies : null) };
}

/** Чи вкладається в межу топу та сума, яку в ньому показано: з енергіями, якщо відома, інакше оренда. Ціни немає — так. */
export const withinPrice = ({ row, text }: Pick<RankedListing, 'row' | 'text'>, max: number): boolean => {
  const { rent, total } = monthlySums(row, text.extracted);
  return (total ?? rent ?? 0) <= max;
};

/** Спільний топ кількох міст: скільки € на місяць важать як 1 бал — що менше, то важливіша ціна. Режим обирають у боті. */
export const MIX_MODES = {
  price: { label: '💰 Дешевше', eurPerPoint: 40 },
  balance: { label: '⚖️ Баланс', eurPerPoint: 75 },
  quality: { label: '✨ Якість', eurPerPoint: 150 },
} as const;
export type MixMode = keyof typeof MIX_MODES;
/** Енергії невідомі: лише для порівняння додаємо цю суму (у більшості оголошень, де про них сказано, вони вже в ціні). */
export const ENERGIES_GUESS = 60;
/** Площа: +1 бал за кожні 15 м² понад 50 (і навпаки), у межах ±2. fit_score від площі практично не залежить (кореляція 0.02 на реальній БД). */
const AREA_BASE = 50;
const AREA_PER_POINT = 15;
const AREA_MAX = 2;

export interface MixScore {
  quality: number;
  area: number;
  /** Скільки балів «з'їдає» місячна ціна. */
  price: number;
  value: number;
}
/** Бал спільного топу: topScore + площа − ціна в абсолютних €, тож міста порівнюються напряму. Ціни немає — рахуємо як `priceMax`. */
export function mixScore(item: RankedListing, priceMax: number, mode: MixMode): MixScore {
  const { rent, total } = monthlySums(item.row, item.text.extracted);
  const m2 = num(item.text.extracted.area_m2);
  const quality = topScore(item);
  const area = m2 === null ? 0 : Math.max(-AREA_MAX, Math.min(AREA_MAX, (m2 - AREA_BASE) / AREA_PER_POINT));
  const price = (total ?? (rent !== null ? rent + ENERGIES_GUESS : priceMax)) / MIX_MODES[mode].eurPerPoint;
  return { quality, area, price, value: quality + area - price };
}

/** Ціна за місяць коротко: «690 €», «550 € + енергії ?». */
function monthlyPrice(row: ListingRow, ex: Extracted): string {
  const { rent, total } = monthlySums(row, ex);
  if (total !== null) return `${total} €`;
  if (rent !== null) return `${rent} € + енергії ?`;
  return row.price_text || 'ціна ?';
}

const roomsTitle = (row: ListingRow, ex: Extracted) => {
  const rooms = num(ex.rooms);
  const area = num(ex.area_m2);
  return [rooms !== null ? `${rooms}-кімн.` : short(row.title, 50), area !== null ? `${Math.round(area)} м²` : null, str(ex.district_or_street, 35)]
    .filter(Boolean)
    .join(' · ');
};

const plain = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '');
/**
 * Лише для топу: схоже, та сама квартира на іншому сайті — однакові ціна, кімнати, площа й вулиця (тексти можуть різнитись).
 * Чогось не вказано → ні. На аналіз і окремі повідомлення не впливає (там — лише безсумнівні дублікати, dedup.ts).
 */
export function looksSameFlat(a: Pick<RankedListing, 'row' | 'text'>, b: Pick<RankedListing, 'row' | 'text'>): boolean {
  const key = ({ row, text: { extracted: ex } }: typeof a) => [row.price, num(ex.rooms), num(ex.area_m2), plain(str(ex.district_or_street) ?? '') || null];
  const kb = key(b);
  return a.row.source !== b.row.source && key(a).every((v, i) => v !== null && v === kb[i]);
}

/** Підпис до кнопок 👍/👎: «2-кімн. · 50 м² · Terasa · 700 €». */
export const voteTarget = ({ row, text }: Pick<RankedListing, 'row' | 'text'>): VoteTarget => ({
  key: topKey(row),
  label: `${roomsTitle(row, text.extracted)} · ${monthlyPrice(row, text.extracted)}`,
});

/** Довжина для ліміту Telegram: теги не рахуються. */
export const visibleLength = (html: string) => html.replace(/<[^>]+>/g, '').length;
export const fitsMessage = (html: string) => visibleLength(html) <= MESSAGE_LIMIT;

/** Довге HTML-повідомлення → частини в межах ліміту; ділиться між записами (порожній рядок), тож теги не рвуться. */
export function splitMessage(html: string): string[] {
  const parts: string[] = [];
  for (const block of html ? html.split('\n\n') : []) {
    const joined = parts.length ? `${parts.at(-1)}\n\n${block}` : block;
    if (parts.length && fitsMessage(joined)) parts[parts.length - 1] = joined;
    else parts.push(block);
  }
  return parts;
}

const TOP_LEGEND = '♨️ підлогове · 🍽 посудомийка · 🧺 пральна · 🌿 балкон · 🚗 паркування · ⭐ вимоги/фото';

/** Один рядок топу чи списку: посилання в заголовку, під ним ціна, меблі, значки й оцінки, далі заїзд і застава. */
function listEntry({ row, text, photo, history }: RankedListing, n: number, isNew = false, city?: string): string {
  const ex = text.extracted;
  const trail = priceTrail(history);
  const cheaper = !trail && row.price_changed && row.price_prev !== null && row.price !== null && row.price < row.price_prev;
  const furnished = str(ex.furnished);
  const icons = [
    hasFloorHeating(ex) ? '♨️' : null,
    hasDishwasher(ex, photo.seen) ? '🍽' : null,
    has(ex, photo.seen, 'washing_machine') ? '🧺' : null,
    has(ex, photo.seen, 'balcony') ? '🌿' : null,
    str(ex.parking) ? '🚗' : null,
  ].filter(Boolean).join('');
  const details = [
    isReserved(ex) ? RESERVED : null,
    `<b>${escapeHtml(monthlyPrice(row, ex))}</b>${cheaper ? ` 🔻 було ${row.price_prev} €` : ''}`,
    `🛋 ${furnished ? (FURNISHED[furnished] ?? escapeHtml(furnished)) : 'меблі ?'}`,
    icons || null,
    `⭐ ${fit(text)}/${photo.score}`,
    photo.ai_photos === 'yes' ? '🤖 фото ШІ' : photo.ai_photos === 'maybe' ? '🤖 фото ШІ?' : null,
  ].filter(Boolean).join(' · ');
  const from = moveIn(ex.available_from, 25);
  const deposit = num(ex.deposit_eur);
  const terms = `📅 ${from ? escapeHtml(from) : 'заїзд ?'} · 💰 застава ${deposit !== null ? `${deposit} €` : '?'}${trail ? ` · ${trail.replace('Ціна: ', '')}` : ''}`;
  return `${n}. ${isNew ? '<b>NEW</b> ' : ''}${city ? `📍 ${escapeHtml(city)} · ` : ''}<a href="${escapeHtml(row.url)}">${escapeHtml(roomsTitle(row, ex))}</a> · ${escapeHtml(row.source)}\n      ${details}\n      ${terms}`;
}

/**
 * Підхожі з невисокою оцінкою тексту — списком замість окремих повідомлень. Ділиться на повідомлення в межах ліміту;
 * `items` кожного — щоб позначити надісланими лише те, що справді пішло.
 */
export function formatWeakList(items: RankedListing[], min: number, city: string): { html: string; items: RankedListing[] }[] {
  const title = `📋 <b>Теж підходять · ${escapeHtml(city)}</b> (оцінка тексту нижче ${min})`;
  const messages: { html: string; items: RankedListing[] }[] = [];
  for (const item of items) {
    const last = messages.at(-1);
    const entry = listEntry(item, (last?.items.length ?? 0) + 1);
    if (last && fitsMessage(`${last.html}\n\n${entry}`)) {
      last.html += `\n\n${entry}`;
      last.items.push(item);
    } else {
      messages.push({ html: `${title}\n\n${listEntry(item, 1)}`, items: [item] });
    }
  }
  return messages;
}

/**
 * Топ у HTML (надсилати з html: true): заголовок — посилання, під ним ціна, меблі, значки наявного і оцінки.
 * seenIds — ключі `source:id` усіх, хто вже колись був у надісланому топі; кого там немає — NEW на початку рядка
 * (лише при першій появі в топі; не задано — без позначок).
 * Топ спільний для всіх сайтів; назва сайту — у рядку кожної квартири.
 */
export const topKey = (row: ListingRow) => `${row.source}:${row.id}`;
export interface TopOptions {
  city?: string;
  priceMax?: number;
  /** Топ на вимогу: момент прогону, за яким його складено («27.12 15:43»). */
  asOf?: string;
  /** Скільки місць було на попередній сторінці. */
  offset?: number;
}
export function formatTop(items: RankedListing[], seenIds?: Set<string>, opts: TopOptions = {}): string {
  if (items.length === 0) return '';
  const offset = opts.offset ?? 0;
  const entries = items.map((item, i) => listEntry(item, offset + i + 1, seenIds !== undefined && !seenIds.has(topKey(item.row))));
  const upTo = opts.priceMax !== undefined && Number.isFinite(opts.priceMax) ? `до ${opts.priceMax} €` : undefined;
  const scope = [opts.city, upTo].filter(Boolean).map((p) => ` · ${escapeHtml(p!)}`).join('');
  const title = opts.asOf === undefined
    ? `🏆 <b>Топ-${items.length} зараз${scope}</b>`
    : `🏆 <b>${offset ? `Топ, місця ${offset + 1}–${offset + items.length}` : `Топ-${items.length}`}${scope}</b> · станом на ${escapeHtml(opts.asOf)}`;
  return `${title} (за вимогами і фото, без ціни)\n<i>${TOP_LEGEND}${opts.asOf === undefined ? ' · NEW — вперше в топі' : ''}</i>\n\n${entries.join('\n\n')}`;
}

/** Місто в шапці спільного топу; `asOf: null` — повних прогонів ще не було, у топі його немає. */
export interface MixedCity {
  name: string;
  priceMax: number;
  asOf: string | null;
  /** Дані давні: після них могли з'явитись нові квартири, а частина цих — зникнути. */
  stale: boolean;
  /** Скільки квартир міста потрапило в топ. */
  count: number;
}
/** Квартира спільного топу; `rank` — справжнє місце серед усіх квартир вибраних міст. */
export interface MixedItem {
  item: RankedListing;
  score: MixScore;
  rank: number;
}
const points = (n: number) => n.toFixed(1).replace('.', ',');
function scoreLine({ quality, area, price, value }: MixScore): string {
  const m2 = Math.abs(area) < 0.05 ? '' : ` ${area > 0 ? '+' : '−'} ${points(Math.abs(area))} площа`;
  return `🧮 <b>${points(value)}</b> = ${quality} якість${m2} − ${points(price)} ціна`;
}
/** Спільний топ кількох міст (лише на вимогу). Місця після `size` — блок «поза топом»: найкращі з міст, яких у топі мало. */
export function formatMixedTop(items: MixedItem[], cities: MixedCity[], { size, total, mode }: { size: number; total: number; mode: MixMode }): string {
  const entry = ({ item, score, rank }: MixedItem) => `${listEntry(item, rank, false, item.row.city)}\n      ${scoreLine(score)}`;
  const top = items.filter((i) => i.rank <= size);
  const outside = items.filter((i) => i.rank > size);
  const range = top.length && top.length < total ? `, місця ${top[0].rank}–${top.at(-1)!.rank}` : '';
  const scope = cities.map((c) =>
    c.asOf === null
      ? `📍 ${escapeHtml(c.name)}: прогонів ще не було`
      : `📍 ${escapeHtml(c.name)} до ${c.priceMax} € — у топі ${c.count} · станом на ${escapeHtml(c.asOf)}${c.stale ? ' ⚠️ застаріло' : ''}`,
  );
  return [
    [`🏆 <b>Спільний топ-${total}${range}</b> · ${MIX_MODES[mode].label}: ${MIX_MODES[mode].eurPerPoint} € = 1 бал`, ...scope, `<i>${TOP_LEGEND}</i>`].join('\n'),
    ...top.map(entry),
    ...(outside.length ? ['➕ <b>Поза топом: найкращі з міст, яких у ньому мало</b> (номер — справжнє місце)', ...outside.map(entry)] : []),
  ].join('\n\n');
}
