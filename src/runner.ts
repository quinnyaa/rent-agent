import { rmSync } from 'node:fs';
import { analyzePhotos, analyzeText, isUnfurnished, type PriceChange } from './analyze/index.ts';
import { PhotoResultSchema, TextResultSchema, type PhotoResult, type TextResult } from './analyze/schemas.ts';
import type { City } from './cities.ts';
import { actualModels, ClaudeAuthError, ClaudeLimitError, claudeAuthFailed, claudeLimitHit } from './claude.ts';
import { AUTH_HINT, describeProblem, problemLines } from './problems.ts';
import type { Db, ListingRow } from './db.ts';
import { duplicateNote, findRepost, findTwin, duplicateOf, isDuplicateNote, twinOutcome, type KnownListing } from './dedup.ts';
import { HttpError } from './http.ts';
import { downloadPhotos, listPhotos, MAX_PHOTOS, photoDir } from './photos.ts';
import type { EffortChoice, ModelChoice } from './settings.ts';
import { describeChoice } from './settings.ts';
import { appendShortlist } from './shortlist.ts';
import { syncGone, syncLine, type SyncResult } from './sync.ts';
import type { Listing, ListingSummary, SourceAdapter } from './sources/types.ts';
import {
  buildCaption, escapeHtml, fitsMessage, formatTop, formatWeakList, looksSameFlat, pickPhotos, rankTop, splitMessage, topKey, voteTarget, withinPrice, type Notifier, type RankedListing,
} from './telegram.ts';
import { LAST_BUTTON_META, tasteExamples, tasteReminder } from './feedback.ts';

export const MAX_ATTEMPTS = 5;
/** reject_reason оголошення без фото (на цей текст спираються SQL-запити в README). */
const NO_PHOTOS = 'немає фото';
const ALERT_COOLDOWN_MS = 6 * 3600_000;
const TOP_N = 12;
/** Скільки ключів пам'ятати в meta.top:seen (найстаріші витісняються). */
const TOP_SEEN_MAX = 2000;

export const log = (msg: string) => console.log(`${new Date().toLocaleTimeString('uk-UA')} ${msg}`);

/** Налаштування прогону: з аргументів, env і settings.env їх збирає run.ts, у тестах задаються напряму. */
export interface RunnerOptions {
  city: City;
  /** Усі джерела з реєстру (потрібні й для перевірки сторінок із БД); обхід пошуку — sourcesFor(city) у run.ts. */
  sources: SourceAdapter[];
  dataDir: string;
  shortlist: string;
  dryRun: boolean;
  /**
   * Режим «лише підсумок»: підхожі не шлються в Telegram поштучно, а одразу позначаються notified (+ shortlist.md);
   * у Telegram іде тільки підсумок запуску з топ-12 (навіть якщо нового не знайдено). Heartbeat не шлеться.
   */
  digest: boolean;
  /** `--recheck id1,id2`: прогнати заново (без кешу), навіть якщо їх немає в пошуку чи вони давно оброблені. */
  recheck: Set<string>;
  models: ModelChoice;
  efforts: EffortChoice;
  photoScoreMin: number;
  /** Підхожі з оцінкою тексту, нижчою за цю, йдуть одним списком, а не окремими повідомленнями. */
  notifyScoreMin: number;
  /** Дорожчі за цю місячну суму в топ не потрапляють (окремі повідомлення й список від цього не залежать). */
  topPriceMax: number;
  /** Бюджет «до» для {{budget}} у критеріях; не задано — DEFAULT_BUDGET. Пошук обмежує `city` (withBudget у run.ts). */
  budget?: number;
  firstRunLimit: number;
  heartbeatHour: number;
}

export interface QueueItem {
  source: SourceAdapter;
  summary: ListingSummary;
  priceChange?: PriceChange;
  /** Примусова переоцінка (--recheck): не брати попередню оцінку фото з кешу. */
  force?: boolean;
}

/** «текст claude-sonnet-5-5, фото claude-haiku-5-5» — що справді відповідало; '' — Claude не викликався. */
export const actualModelsLine = (): string =>
  Object.entries(actualModels()).map(([step, ids]) => `${step} ${ids.join(' + ')}`).join(', ');

export class Runner {
  stats = { seen: 0, newCount: 0, matched: 0 };
  errors: string[] = [];
  pageErrors = 0;
  /** Причини, чому оголошення лишились необробленими (причина → кількість) — у підсумок Telegram. */
  problems = new Map<string, number>();
  /** Підхожі, які не вдалося надіслати в Telegram у цьому запуску. */
  telegramFailed = 0;
  /** Підхожі з попередніх запусків, які вдалося дослати в цьому. */
  resent = 0;
  // Підсумок запуску для Telegram
  outcomes = { processed: 0, priceChanged: 0, matched: 0, rejected: 0, duplicates: 0, pending: 0, gone: 0, skipped: 0 };

  /** skipped_initial, які є в поточному пошуку, у його порядку — кандидати для --backlog. */
  private backlog: QueueItem[] = [];
  /** Підхожі з низькою оцінкою тексту (`source:id`) — підуть списком разом із підсумком. */
  private weak = new Set<string>();
  private weakSent = 0;
  /** Попередження про неповний пошук — у підсумок Telegram (і в errors → runs.error). */
  private searchWarnings: string[] = [];
  /** Відправки в Telegram, що йдуть у фоні: паузи Telegram не мають затримувати пошук і аналіз. */
  private inFlight: Promise<void>[] = [];

  readonly startedAt = new Date().toISOString();
  /** Оголошення, сторінку яких успішно відкрили в цьому запуску — для топу їх не перевіряємо вдруге. */
  private openedNow = new Set<string>();
  /** Джерела, пошук яких у цьому запуску вдався: лише про них відомо, чого в пошуку вже немає (для --sync). */
  private searched = new Set<string>();

  /** Усі, хто колись був у топі, разом із щойно сформованим — у meta.top:seen після успішної відправки. */
  private pendingTopSeen: string[] | null = null;

  /** Результат звірки (--sync) — рядок у підсумок Telegram. */
  private syncResult: SyncResult | null = null;

  /** Приклади з оцінок 👍/👎 для аналізу тексту; порожньо, доки їх мало. */
  private taste = '';

  constructor(private db: Db, private notifier: Notifier, private o: RunnerOptions) {}

  /** --sync: записи міста, яких не було в цьому пошуку, перевіряємо по одному; зниклі видаляємо. */
  async sync() {
    if (this.stats.seen === 0) return log('звірка: пошук не вдався — пропускаю, щоб не видалити зайвого');
    // Якщо пошук джерела впав, усі його записи виглядають «відсутніми в пошуку» — їх не чіпаємо (і не шлемо сотню запитів)
    const rows = this.db
      .notSeenSince(this.startedAt, this.o.city.name)
      .filter((r) => this.searched.has(r.source) && !this.openedNow.has(`${r.source}:${r.id}`));
    log(`звірка: у БД ${rows.length} оголошень, яких немає в пошуку — перевіряю сторінки`);
    this.syncResult = await syncGone(rows, {
      isAlive: async (row) => this.o.sources.find((s) => s.name === row.source)?.isAlive(row.url) ?? null,
      remove: (row) => this.removeListing(row.source, row.id),
      dryRun: this.o.dryRun,
      log,
    });
    log(syncLine(this.syncResult, this.o.dryRun));
    if (!this.o.dryRun) this.db.setMeta('sync:last', JSON.stringify({ at: new Date().toISOString(), ...this.syncResult }));
  }

  /** Запускає відправку у фоні; дочекатись усіх — settle(). */
  private background(task: Promise<unknown>) {
    this.inFlight.push(
      task.then(() => undefined, (err: Error) => {
        log(`відправка впала: ${err.message}`);
        this.errors.push(`відправка: ${err.message}`);
      }),
    );
  }

  /** Чекає на всі фонові відправки (перед підсумком і перед закриттям БД). */
  async settle() {
    while (this.inFlight.length) await Promise.all(this.inFlight.splice(0));
  }

  problem(reason: string) {
    this.problems.set(reason, (this.problems.get(reason) ?? 0) + 1);
  }

  /**
   * Спільний топ-N з усіх сайтів: підхожі, які зараз є в пошуку, за балами (rankTop). Та сама квартира на двох сайтах
   * (позначка «дублікат …» або looksSameFlat) займає одне місце. Кожного кандидата перевіряємо, що сторінка ще відкривається; видалені
   * прибираємо з БД (removeListing) і беремо наступного з рейтингу, поки не набереться N. Немає кого показати → ''.
   */
  async topMessage(): Promise<string> {
    if (this.stats.seen === 0) return ''; // пошук не вдався — не знаємо, що ще актуальне
    const items = this.db.activeMatches(this.startedAt, this.o.city.name).flatMap((row) => {
      const text = TextResultSchema.safeParse(JSON.parse(row.text_result_json!));
      const photo = PhotoResultSchema.safeParse(JSON.parse(row.photo_result_json!));
      if (!text.success || !photo.success) return [];
      // Надіслані раніше квартири без меблів (до появи цієї вимоги) у топ не беремо
      return isUnfurnished(text.data, photo.data) ? [] : [{ row, text: text.data, photo: photo.data, history: this.db.priceHistory(row.source, row.id) }];
    }).filter((item) => withinPrice(item, this.o.topPriceMax));
    // NEW — лише при першій появі в топі: top:seen — усі, хто вже був у надісланому топі
    // (top:last — старий формат, лише попередній топ; беремо як стартовий список). Зберігаємо після успішної відправки.
    const prevRaw = this.db.getMeta('top:seen') ?? this.db.getMeta('top:last');
    const seen = prevRaw ? (JSON.parse(prevRaw) as string[]) : [];
    const byKey = new Map(items.map((i) => [topKey(i.row), i.row]));
    /** Ключ квартири: за позначками «дублікат …» доходимо до першого оголошення. */
    const flatKey = (row: ListingRow) => {
      const path = [topKey(row)];
      for (let next = duplicateOf(row); next && !path.includes(next); ) {
        path.push(next);
        const twin = byKey.get(next);
        next = twin && duplicateOf(twin);
      }
      return path.at(-1)!;
    };
    const shown = new Set<string>();
    const top: RankedListing[] = [];
    for (const item of rankTop(items, items.length)) {
      if (top.length >= TOP_N) break;
      const { row } = item;
      if (shown.has(flatKey(row)) || top.some((t) => looksSameFlat(t, item))) continue;
      const source = this.o.sources.find((s) => s.name === row.source);
      // null (не вдалося перевірити) — лишаємо в топі, щоб не викидати через тимчасовий збій
      const alive = this.openedNow.has(topKey(row)) || !source || (await source.isAlive(row.url)) !== false;
      if (alive) {
        shown.add(flatKey(row));
        top.push(item);
      } else {
        if (!this.o.dryRun) this.removeListing(row.source, row.id);
        log(`топ: ${topKey(row)} більше не відкривається → ${this.o.dryRun ? 'було б видалено (dry-run)' : 'видалено з БД'}, беру наступне`);
      }
    }
    const current = top.map((t) => topKey(t.row));
    this.pendingTopSeen = [...seen.filter((k) => !current.includes(k)), ...current].slice(-TOP_SEEN_MAX);
    return formatTop(top, prevRaw ? new Set(seen) : undefined, { city: this.o.city.name, priceMax: this.o.topPriceMax });
  }

  async alert(key: string, message: string) {
    const metaKey = `alert:${key}`;
    const last = Number(this.db.getMeta(metaKey) ?? 0);
    if (Date.now() - last < ALERT_COOLDOWN_MS) return log(`(алерт «${key}» вже надсилався нещодавно)`);
    try {
      await this.notifier.sendMessage(`🚨 rent-agent · ${this.o.city.name}: ${message}`);
      if (!this.o.dryRun) this.db.setMeta(metaKey, String(Date.now()));
    } catch (err) {
      log(`не вдалося надіслати алерт: ${(err as Error).message}`);
    }
  }

  /** Збирає пошук, оновлює БД, повертає чергу на обробку. */
  async collect(source: SourceAdapter): Promise<QueueItem[]> {
    let summaries: ListingSummary[];
    try {
      summaries = await source.fetchSearch(this.o.city, (msg) => {
        log(`УВАГА: ${source.name}: ${msg}`);
        this.searchWarnings.push(`⚠️ ${source.name}: ${msg}`);
        this.errors.push(`${source.name}: ${msg}`);
      });
    } catch (err) {
      log(`${source.name}: пошук впав — ${(err as Error).message}`);
      this.errors.push(`${source.name} пошук: ${(err as Error).message}`);
      this.background(this.alert(`${source.name}:search`, `пошук ${source.name} впав: ${(err as Error).message}`));
      return [];
    }
    log(`${source.name}: у пошуку ${summaries.length} оголошень`);
    if (summaries.length === 0) {
      this.errors.push(`${source.name}: 0 оголошень`);
      this.background(this.alert(`${source.name}:empty`, `пошук ${source.name} повернув 0 оголошень — можливо, змінилась розмітка`));
      return [];
    }
    this.stats.seen += summaries.length;
    this.searched.add(source.name);

    const firstRun = this.db.isEmpty(source.name, this.o.city.name);
    if (firstRun) log(`${source.name}: перший запуск — обробляю перші ${this.o.firstRunLimit}, решта skipped_initial`);

    const queue: QueueItem[] = [];
    summaries.forEach((s, i) => {
      const row = this.db.get(s.source, s.id);
      if (!row) {
        const skip = firstRun && i >= this.o.firstRunLimit;
        this.db.insertSummary(s, skip ? 'skipped_initial' : 'new', this.o.city.name);
        if (skip) {
          this.backlog.push({ source, summary: s });
        } else {
          this.stats.newCount++;
          queue.push({ source, summary: s });
        }
        return;
      }
      const { priceChanged } = this.db.touch(s, row);
      if (priceChanged) {
        log(`  ${s.id}: ціна ${row.price_text} → ${s.priceText}`);
        queue.push({ source, summary: s, priceChange: { from: row.price, to: s.price } });
      } else if ((row.status === 'new' || row.status === 'pending_analysis') && row.attempts < MAX_ATTEMPTS) {
        const priceChange = row.price_changed ? { from: row.price_prev, to: row.price } : undefined;
        queue.push({ source, summary: s, priceChange });
      } else if (row.status === 'rejected' && row.reject_reason === NO_PHOTOS && s.hasPhoto && !row.photo_retry) {
        log(`  ${s.id}: раніше без фото, тепер у пошуку є мініатюра — перевіряю ще раз`);
        this.db.requeueForPhotos(s.source, s.id);
        queue.push({ source, summary: s });
      } else if (row.status === 'skipped_initial' && !this.o.recheck.has(s.id)) {
        this.backlog.push({ source, summary: s });
      }
    });
    // --recheck: примусово в чергу (спершу), зокрема ті, яких уже немає в пошуку
    const forced: QueueItem[] = [];
    for (const id of this.o.recheck) {
      const row = this.db.get(source.name, id);
      if (!row || row.city !== this.o.city.name) continue;
      const queued = queue.find((q) => q.summary.id === id);
      if (queued) {
        queued.force = true;
        continue;
      }
      const summary: ListingSummary = {
        source: row.source, id: row.id, url: row.url, title: row.title, price: row.price,
        priceText: row.price_text, location: row.location, date: row.posted_date, isTop: false,
      };
      forced.push({ source, summary, force: true });
    }
    if (this.o.recheck.size) log(`${source.name}: примусова перевірка ${forced.length + queue.filter((q) => q.force).length} з ${this.o.recheck.size}`);
    return [...forced, ...queue];
  }

  /**
   * Повна обробка одного оголошення. Запускається для всіх одночасно:
   * HTTP-запити самі стають у послідовну чергу (http.ts), виклики Claude — не більше CLAUDE_PARALLEL (claude.ts).
   * Повертає 'skipped', якщо до аналізу не дійшло через ліміт Claude.
   */
  async process({ source, summary: s, priceChange, force }: QueueItem, label: string): Promise<'done' | 'skipped'> {
    const say = (msg: string) => log(`${label} ${s.id} ${msg}`);
    const prev = this.db.get(s.source, s.id)!;
    if (claudeLimitHit()) return 'skipped';

    let listing: Listing;
    try {
      listing = await source.fetchListing(s);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) {
        this.removeListing(s.source, s.id);
        say('→ сторінка зникла, видалено з БД');
        return 'done';
      }
      this.pageErrors++;
      this.problem(describeProblem('сторінка', err, s.source));
      this.db.setStatus(s.source, s.id, 'pending_analysis', { error: `сторінка: ${(err as Error).message}` });
      say(`→ помилка сторінки: ${(err as Error).message}`);
      return 'done';
    }
    // «Cena:» на сторінці не знайдено — лишаємо ціну з картки, інакше наступний пошук бачив би хибну зміну ціни
    if (!listing.priceText) listing = { ...listing, price: s.price, priceText: s.priceText };
    this.db.saveDetails(listing);
    this.openedNow.add(`${s.source}:${s.id}`);
    say(`сторінку отримано: ${listing.priceText || 'ціна ?'}${priceChange ? ` (ціна змінилась: ${priceChange.from ?? '?'} → ${priceChange.to ?? '?'} €)` : ''}, фото ${listing.photoUrls.length}, текст ${listing.description.length} симв.`);

    // 0. Безсумнівний дублікат (інший сайт або повторна публікація) — без виклику Claude і без другого повідомлення
    if (!force && (await this.duplicate(source, listing, !prev.text_result_json, say))) return 'done';

    // 1. Текст
    let text: TextResult;
    try {
      text = await analyzeText(listing, priceChange, this.o.city.name, this.o.models.text, this.o.efforts.text, say, this.taste, this.o.budget);
      this.db.saveTextResult(s.source, s.id, text);
    } catch (err) {
      return this.claudeFailed(s, 'текст', err, say);
    }
    say(`текст: ${text.verdict} ${text.score}/10 — ${text.summary_uk}`);
    if (text.verdict === 'no') say('→ відхилено за текстом');
    if (text.verdict === 'no') {
      const reason = [...text.reasons, ...text.red_flags].join('; ');
      this.db.setStatus(s.source, s.id, 'rejected', { reason: `текст: ${reason}` });
      return 'done';
    }

    // 2. Фото
    if (listing.photoUrls.length === 0) {
      this.db.savePhotoResult(s.source, s.id, null);
      this.db.setStatus(s.source, s.id, 'rejected', { reason: NO_PHOTOS });
      say('→ без фото, не надсилаю');
      return 'done';
    }
    const dir = photoDir(this.o.dataDir, s.source, s.id);
    let photo: PhotoResult;
    const prevPhoto = prev.photo_result_json ? PhotoResultSchema.safeParse(JSON.parse(prev.photo_result_json)) : null;
    // Стара оцінка годиться, лише якщо на диску всі фото: раніше бралися тільки перші 6, така оцінка неповна
    const wanted = Math.min(listing.photoUrls.length, MAX_PHOTOS);
    const samePhotos = prev.photos_json === JSON.stringify(listing.photoUrls) && listPhotos(dir).length >= wanted;
    // Оцінка без поля furnished — стара: не знаємо, чи є меблі, тож оцінюємо фото заново
    if (prevPhoto?.success && prevPhoto.data.furnished !== undefined && samePhotos && !force) {
      photo = prevPhoto.data;
      say(`фото без змін, використовую попередню оцінку ${photo.score}/10`);
    } else {
      const dlStarted = Date.now();
      say(`↓ фото: завантажую ${wanted} з ${listing.photoUrls.length}`);
      const files = await downloadPhotos(listing.photoUrls, dir);
      say(`↓ фото: завантажено ${files.length} за ${Math.round((Date.now() - dlStarted) / 1000)} с`);
      if (files.length === 0) {
        this.db.setStatus(s.source, s.id, 'pending_analysis', { error: 'фото не завантажились' });
        this.problem(`фото не завантажились з ${s.source}`);
        say('→ фото не завантажились');
        return 'done';
      }
      try {
        photo = await analyzePhotos(listing, text, dir, files, this.o.models.photo, this.o.efforts.photo, this.o.city.name, say, this.o.budget);
        this.db.savePhotoResult(s.source, s.id, photo);
      } catch (err) {
        return this.claudeFailed(s, 'фото', err, say);
      }
      say(`фото: ${photo.score}/10 — ${photo.summary_uk}`);
    }
    if (photo.score < this.o.photoScoreMin) {
      say(`→ відхилено за фото (${photo.score} < ${this.o.photoScoreMin})`);
      this.db.setStatus(s.source, s.id, 'rejected', {
        reason: `фото ${photo.score}/10 < ${this.o.photoScoreMin}: ${photo.summary_uk}`,
      });
      return 'done';
    }
    if (isUnfurnished(text, photo)) {
      say('→ відхилено за фото: без меблів');
      this.db.setStatus(s.source, s.id, 'rejected', { reason: `фото ${photo.score}/10: без меблів — ${photo.furniture}` });
      return 'done';
    }

    this.db.setStatus(s.source, s.id, 'matched');
    this.stats.matched++;
    const row = this.db.get(s.source, s.id)!;
    if (!this.postponeWeak(row, say)) this.background(this.deliver(row, say));
    return 'done';
  }

  /**
   * Якщо це саме оголошення вже має вердикт — в іншому джерелі або як зникле старе на тому ж сайті — переносить вердикт
   * сюди. true — оброблено як дублікат. Двійник без вердикту або відхилений за фото → false (аналізуємо як звичайне:
   * краще надіслати двічі, ніж пропустити). `isNew` — ще не аналізувалось: лише таке може бути повторною публікацією.
   */
  async duplicate(source: SourceAdapter, listing: Listing, isNew: boolean, say: (m: string) => void): Promise<boolean> {
    if (listing.price === null) return false;
    const twin = findTwin(listing, this.db.twinCandidates(listing.source, this.o.city.name, listing.price));
    const outcome = twin && twinOutcome(twin);
    if (twin && outcome) {
      this.copyVerdict(listing, twin, outcome, say);
      return true;
    }
    return isNew && (await this.repost(source, listing, say));
  }

  /** Повторна публікація під новим ID: той самий текст і ціна, а стара сторінка точно зникла. */
  private async repost(source: SourceAdapter, listing: Listing, say: (m: string) => void): Promise<boolean> {
    const find = () => findRepost(listing, this.db.repostCandidates(listing.source, listing.id, this.o.city.name, listing.price!));
    const found = find();
    if (!found) return false;
    for (const old of found.olds) {
      if (old.removed || (await source.isAlive(old.url)) === false) continue;
      say(`той самий текст і ціна, що в ${old.id}, але та сторінка жива або не перевірена — аналізую як окреме`);
      return false;
    }
    // Поки перевіряли, стару пару могло вже забрати інше оголошення з тим самим текстом — тоді це окрема квартира
    const ids = (r: typeof found | null) => r?.olds.map((o) => o.id).join();
    if (ids(find()) !== ids(found)) return false;
    this.copyVerdict(listing, found.olds.at(-1)!, found.outcome, say);
    if (this.o.dryRun) return true;
    // Старі записи використано: прибираємо без сліду, інакше вони приховали б ще й інше оголошення з тим самим текстом
    for (const old of found.olds) {
      this.db.movePriceHistory(old.source, old.id, listing.id);
      if (old.removed) this.db.forgetRemoved(old.source, old.id);
      else this.removeListing(old.source, old.id, { remember: false });
    }
    return true;
  }

  private copyVerdict(listing: Listing, twin: KnownListing, outcome: 'matched' | 'rejected', say: (m: string) => void) {
    const note = duplicateNote(twin);
    if (outcome === 'matched') {
      this.db.markDuplicateMatch(listing.source, listing.id, twin, note);
      say(`→ ${note}${twin.url ? ` (${twin.url})` : ''}: уже підійшло там — окремо не надсилаю`);
    } else {
      this.db.saveTextResult(listing.source, listing.id, JSON.parse(twin.text_result_json!));
      // Двійник сам міг бути дублікатом — ланцюжок приміток не накопичуємо
      const reason = twin.reject_reason!.replace(/^текст:\s*(?:дублікат \S+ — )?/, '');
      this.db.setStatus(listing.source, listing.id, 'rejected', { reason: `текст: ${note} — ${reason}` });
      say(`→ ${note}: там відхилено за текстом — не аналізую вдруге`);
    }
  }

  claudeFailed(s: ListingSummary, stage: 'текст' | 'фото', err: unknown, say: (m: string) => void): 'done' | 'skipped' {
    const message = (err as Error).message;
    // Авторизація/ліміт — окремий рядок у підсумку (стосується всієї черги), решта причин рахується поштучно
    if (!(err instanceof ClaudeLimitError)) this.problem(describeProblem(stage, err));
    if (err instanceof ClaudeLimitError) {
      // Не вина оголошення — спробу не рахуємо
      this.db.setStatus(s.source, s.id, 'pending_analysis', { error: `${stage}: ${message}`, countAttempt: false });
      say(err instanceof ClaudeAuthError || claudeAuthFailed() ? `→ Claude не авторизований, відкладено: ${message}` : `→ ліміт Claude, відкладено на наступний запуск`);
      return 'skipped';
    }
    this.db.setStatus(s.source, s.id, 'pending_analysis', { error: `${stage}: ${message}` });
    say(`→ помилка Claude (${stage}): ${message}`);
    return 'done';
  }

  /** true — оцінка тексту нижча за поріг: оголошення піде списком. У digest окремих повідомлень і так немає. */
  private postponeWeak(row: ListingRow, say: (m: string) => void = (m) => log(`${row.id} ${m}`)): boolean {
    const { score } = TextResultSchema.parse(JSON.parse(row.text_result_json!));
    if (this.o.digest || score >= this.o.notifyScoreMin) return false;
    this.weak.add(topKey(row));
    say(`→ ✅ підходить, але оцінка тексту ${score} < ${this.o.notifyScoreMin} — піде списком`);
    return true;
  }

  /** Надсилає список слабших підхожих. Не прийняв Telegram — лишаються matched, підуть списком наступного запуску. */
  private async sendWeak() {
    const items = [...this.weak].flatMap((key): RankedListing[] => {
      const [source, id] = key.split(':');
      const row = this.db.get(source, id);
      // Поки йшов прогін, оголошення могло зникнути, подешевшати й повернутись у чергу
      if (row?.status !== 'matched') return [];
      return [{
        row, text: TextResultSchema.parse(JSON.parse(row.text_result_json!)), photo: PhotoResultSchema.parse(JSON.parse(row.photo_result_json!)),
        history: this.db.priceHistory(source, id),
      }];
    });
    this.weak.clear();
    for (const message of formatWeakList(rankTop(items, items.length), this.o.notifyScoreMin, this.o.city.name)) {
      try {
        await this.notifier.sendMessage(message.html, { html: true });
      } catch (err) {
        this.telegramFailed += message.items.length;
        log(`→ Telegram: список не надіслано: ${(err as Error).message} (повтор наступного запуску)`);
        continue;
      }
      this.weakSent += message.items.length;
      if (this.o.dryRun) continue;
      for (const { row, text, photo, history } of message.items) {
        this.db.markNotified(row.source, row.id, row.price_text);
        appendShortlist(this.o.shortlist, row, text, photo, buildCaption(row, text, photo, history));
      }
      log(`← Telegram: ✅ список із ${message.items.length} надіслано, додано в shortlist.md`);
    }
  }

  /** true — оголошення доставлено (у digest — позначено, у dry-run — показано в консолі). */
  async deliver(row: ListingRow, say: (m: string) => void = (m) => log(`${row.id} ${m}`)): Promise<boolean> {
    const text = TextResultSchema.parse(JSON.parse(row.text_result_json!));
    const photo = PhotoResultSchema.parse(JSON.parse(row.photo_result_json!));
    const dir = photoDir(this.o.dataDir, row.source, row.id);
    const caption = buildCaption(row, text, photo, this.db.priceHistory(row.source, row.id));
    const photos = pickPhotos(dir, listPhotos(dir), photo.best_photos);
    if (this.o.digest) {
      if (this.o.dryRun) {
        say('→ ✅ підходить (digest, dry-run)');
        return true;
      }
      this.db.markNotified(row.source, row.id, row.price_text);
      appendShortlist(this.o.shortlist, row, text, photo, caption);
      say('→ ✅ підходить (digest: без окремого повідомлення), додано в shortlist.md');
      return true;
    }
    say(`→ Telegram: відправляю ${photos.length} фото + підпис ${caption.length} симв.`);
    try {
      await this.notifier.sendListing(caption, photos, voteTarget({ row, text }));
    } catch (err) {
      this.telegramFailed++;
      say(`→ Telegram: ${(err as Error).message} (повтор наступного запуску)`);
      return false;
    }
    if (this.o.dryRun) {
      say('→ ✅ підходить (dry-run, не надіслано)');
      return true;
    }
    this.db.markNotified(row.source, row.id, row.price_text);
    this.db.setMeta(LAST_BUTTON_META, new Date().toISOString());
    appendShortlist(this.o.shortlist, row, text, photo, caption);
    say('← Telegram: ✅ надіслано, додано в shortlist.md');
    return true;
  }

  /** Оголошення, що більше не відкривається: прибрати з БД разом із фото на диску. */
  removeListing(source: string, id: string, opts?: { remember: boolean }) {
    this.db.remove(source, id, opts);
    rmSync(photoDir(this.o.dataDir, source, id), { recursive: true, force: true });
  }

  /** Обробляє оголошення і рахує, чим закінчилось. */
  async processAndCount(item: QueueItem, label: string) {
    const out = this.outcomes;
    if ((await this.process(item, label)) === 'skipped') {
      out.skipped++;
      return;
    }
    out.processed++;
    if (item.priceChange) out.priceChanged++;
    const row = this.db.get(item.summary.source, item.summary.id);
    const status = row?.status;
    if (isDuplicateNote(row?.reject_reason)) out.duplicates++;
    else if (status === 'matched' || status === 'notified') out.matched++;
    else if (status === 'rejected') out.rejected++;
    else if (!status || status === 'gone') out.gone++; // рядка немає — видалено як зникле
    else out.pending++;
  }

  /**
   * Досилає підхожі, які не вдалося надіслати раніше. Перед тим перевіряє, що сторінка ще є: зниклі видаляє,
   * а якщо перевірити не вдалося (null) — надсилає. У dry-run лише показує. Самі відправки йдуть у фоні.
   */
  async resendUnsent() {
    const rows = this.db.unsentMatches(this.o.city.name);
    if (rows.length === 0) return;
    // digest не шле поштучно, а лише позначив би їх надісланими — хай дочекаються звичайного прогону
    if (this.o.digest) return log(`не надіслано раніше: ${rows.length} — у режимі digest не досилаю`);
    log(`не надіслано раніше: ${rows.length} — перевіряю сторінки й досилаю`);
    for (const row of rows) {
      const alive = (await this.o.sources.find((s) => s.name === row.source)?.isAlive(row.url)) ?? null;
      if (alive === false) {
        log(`${row.id} сторінка зникла → ${this.o.dryRun ? 'було б видалено (dry-run)' : 'видалено з БД, не досилаю'}`);
        if (!this.o.dryRun) this.removeListing(row.source, row.id);
        this.outcomes.gone++;
        continue;
      }
      if (alive) this.openedNow.add(`${row.source}:${row.id}`);
      if (this.postponeWeak(row)) continue;
      this.background(
        this.deliver(row).then((sent) => {
          if (sent) this.resent++;
        }),
      );
    }
  }

  /**
   * Пошук і обробка всіх джерел; повертає, скільки оголошень лишилось у черзі через --limit.
   * `backlog` — скільки відкладених першим запуском (skipped_initial) взяти після черг усіх джерел, у межах того ж ліміту.
   */
  async processAll(sources: SourceAdapter[], limit: number, backlog = 0): Promise<number> {
    this.taste = tasteExamples(this.db.votes());
    if (this.taste) log('аналіз враховує твої оцінки 👍/👎 (prompts/taste.md)');
    let budget = limit;
    let left = 0;
    for (const source of sources) {
      const queue = await this.collect(source);
      const take = queue.slice(0, Math.max(0, budget));
      budget -= take.length;
      log(`${source.name}: в обробку ${take.length}${queue.length > take.length ? ` з ${queue.length}` : ''}`);
      // Усі одночасно: темп задають черга HTTP і ліміт паралельних викликів Claude
      await Promise.all(take.map((item, i) => this.processAndCount(item, `[${i + 1}/${take.length}]`)));
      left += queue.length - take.length;
    }
    const old = this.backlog.slice(0, Math.max(0, Math.min(backlog, budget)));
    if (old.length) {
      log(`відкладені першим запуском: в обробку ${old.length} з ${this.backlog.length}`);
      await Promise.all(old.map((item, i) => this.processAndCount(item, `[💤 ${i + 1}/${old.length}]`)));
    }
    return left;
  }

  /** Рядки, які мають бути в підсумку, навіть якщо цей запуск нічого не аналізував. */
  private commonLines(): string[] {
    const lines: string[] = [];
    if (this.resent) lines.push(`📨 ${this.o.dryRun ? 'було б дослано' : 'дослано'} з минулого разу: ${this.resent}`);
    if (this.weakSent) lines.push(`📋 списком (оцінка тексту нижче ${this.o.notifyScoreMin}): ${this.weakSent}`);
    if (this.telegramFailed) lines.push(`📨 не вдалося надіслати в Telegram: ${this.telegramFailed} (дошлю наступного запуску)`);
    if (this.outcomes.gone) lines.push(`🗑 зникли: ${this.outcomes.gone}`);
    lines.push(...this.searchWarnings);
    if (this.syncResult) lines.push(syncLine(this.syncResult, this.o.dryRun));
    return lines;
  }

  /** Повідомлення після запуску: скільки проаналізовано, підійшло, дослано; якщо нового немає — коротке. */
  async runSummary(left: number) {
    await this.settle();
    await this.sendWeak();
    const asleep = this.db.skippedInitialCount(this.o.city.name);
    const asleepLine = asleep ? [`💤 ще не аналізувались: ${asleep}`] : [];
    const out = this.outcomes;
    if (!this.o.digest && out.processed === 0 && out.skipped === 0 && left === 0) {
      const common = this.commonLines();
      // Пошук упав — про це вже був алерт; підсумок потрібен, лише якщо є що сказати про досилання
      if (this.stats.seen === 0 && common.length === 0) return;
      try {
        const head = this.stats.seen === 0 ? 'пошук не вдався' : `нових квартир не знайдено (у пошуку ${this.stats.seen})`;
        const text = [`🔍 ${this.o.city.name}: ${head}`, ...common, ...asleepLine].join('\n');
        await this.notifier.sendMessage(text);
        log(`← Telegram: «нових не знайдено» надіслано\n${text}`);
      } catch (err) {
        log(`не вдалося надіслати підсумок: ${(err as Error).message}`);
      }
      return;
    }
    const lines = [
      `📊 rent-agent · ${this.o.city.name}: у пошуку ${this.stats.seen}, проаналізовано ${out.processed}` +
        (out.priceChanged ? ` (зі зміною ціни ${out.priceChanged})` : ''),
    ];
    if (out.processed) lines.push(`✅ підійшло: ${out.matched}`, `❌ не підійшло: ${out.rejected}`);
    if (out.processed) lines.push(`🤖 моделі: ${describeChoice(this.o.models, this.o.efforts)}`);
    const actual = actualModelsLine();
    if (actual) lines.push(`   фактично: ${actual}`);
    if (out.duplicates) lines.push(`♻️ дублікати й повторні публікації (не аналізую вдруге): ${out.duplicates}`);
    if (out.pending) lines.push(`⏳ відкладено через помилки: ${out.pending}`, ...problemLines(this.problems));
    lines.push(...this.commonLines());
    if (out.skipped) {
      const why = claudeAuthFailed() ? `🔑 ${AUTH_HINT}` : '⚠️ ліміт підписки Claude вичерпано — продовжу наступного запуску';
      lines.push(`⏸ не проаналізовано: ${out.skipped}`, `   ${why}`);
    }
    const stuck = this.db.stuckCount(this.o.city.name, MAX_ATTEMPTS);
    if (stuck) lines.push(`🧱 застрягли після ${MAX_ATTEMPTS} невдалих спроб: ${stuck} (причина — у лозі/БД, поле error)`);
    if (left - out.skipped > 0) lines.push(`У черзі ще: ${left - out.skipped}`);
    lines.push(...asleepLine);
    const reminder = tasteReminder(this.db.votes(), Number(this.db.getMeta('feedback:reminded') ?? 0));
    if (reminder) lines.push(reminder.line);
    try {
      // Підсумок + топ — одним повідомленням; не вміщується в 4096 символів — топ окремо
      const top = await this.topMessage();
      const head = escapeHtml(lines.join('\n'));
      const together = top ? `${head}\n\n${top}` : head;
      for (const part of fitsMessage(together) ? [together] : [head, ...splitMessage(top)]) await this.notifier.sendMessage(part, { html: true });
      if (top && this.pendingTopSeen && !this.o.dryRun) this.db.setMeta('top:seen', JSON.stringify(this.pendingTopSeen));
      if (reminder && !this.o.dryRun) this.db.setMeta('feedback:reminded', String(reminder.total));
      // Текст (без топу) — у лог: прочитати надіслане бот не може
      log(`← Telegram: підсумок запуску надіслано\n${lines.join('\n')}`);
    } catch (err) {
      log(`не вдалося надіслати підсумок: ${(err as Error).message}`);
    }
  }

  async heartbeat() {
    const now = new Date();
    const today = now.toLocaleDateString('sv-SE'); // YYYY-MM-DD, локальний час
    if (now.getHours() < this.o.heartbeatHour || this.db.getMeta('heartbeat') === today) return;
    const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
    const st = this.db.runStatsSince(since, this.o.city.name);
    await this.notifier.sendMessage(
      `💓 rent-agent · ${this.o.city.name} за добу: запусків ${st.runs}, перевірено ${st.seen}, нових ${st.new_count}, підхожих ${st.matched}` +
        (st.errors ? `, з помилками ${st.errors}` : ''),
    );
    if (!this.o.dryRun) this.db.setMeta('heartbeat', today);
  }
}
