import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CITY } from './cities.ts';
import { MIN_FINGERPRINT, textFingerprint, type KnownListing } from './dedup.ts';
import type { Listing, ListingSummary } from './sources/types.ts';

/**
 * Статуси:
 *  new              — знайдено, ще не оброблено (або ціна змінилась → обробити знову)
 *  pending_analysis — помилка/ліміт Claude чи сайту, повтор наступного запуску
 *  rejected         — не підходить (причина в reject_reason)
 *  matched          — підходить, ще не надіслано (dry-run або помилка Telegram)
 *  notified         — надіслано в Telegram
 *  skipped_initial  — не оброблялось при першому запуску (поза FIRST_RUN_LIMIT)
 *  gone             — застарілий: видалені оголошення тепер прибираються з БД (Db.remove), статус лишено для сумісності
 */
export type Status = 'new' | 'pending_analysis' | 'rejected' | 'matched' | 'notified' | 'skipped_initial' | 'gone';

export interface ListingRow {
  source: string;
  id: string;
  /** Місто пошуку (City.name), у якому знайдено оголошення. */
  city: string;
  url: string;
  title: string;
  price: number | null;
  price_text: string;
  price_prev: number | null;
  price_changed: number;
  location: string;
  posted_date: string | null;
  raw_text: string | null;
  photos_json: string | null;
  first_seen: string;
  last_seen: string;
  status: Status;
  reject_reason: string | null;
  error: string | null;
  attempts: number;
  text_result_json: string | null;
  photo_result_json: string | null;
  notified_at: string | null;
  /** 1 — «немає фото» вже раз перевіряли знову, бо в пошуку з'явилась мініатюра. */
  photo_retry: number;
  /** 1 — додано за посиланням із чату, а не з пошуку. */
  requested: number;
}

export interface RunRow {
  id: number;
  started_at: string;
  finished_at: string | null;
  seen: number;
  new_count: number;
  matched: number;
  error: string | null;
  city: string;
}

export interface PricePoint {
  price: number;
  at: string;
}

/** Оцінка з кнопок 👍/👎 зі знімком оголошення: саме оголошення з БД згодом зникає. */
export interface VoteRow {
  source: string;
  id: string;
  user_id: number;
  vote: 1 | -1;
  at: string;
  city: string;
  title: string;
  url: string;
  price: number | null;
  text_score: number | null;
  photo_score: number | null;
  summary: string | null;
  /** JSON з extracted (поверх, парковка, район…) — без цього після видалення оголошення не видно, що саме оцінили. */
  facts: string | null;
}

/** Посилання з чату, яке чекає на перевірку (src/links.ts). */
export interface LinkRequest {
  source: string;
  id: string;
  message_id: number;
  url: string;
  at: string;
  attempts: number;
  next_at: string;
  /** 1 — про затримку вже повідомили. */
  warned: number;
}

/** Скільки пам'ятати видалені оголошення: та сама квартира, здана знову через кілька місяців, — уже новина. */
export const REMOVED_KEEP_DAYS = 60;

const now = () => new Date().toISOString();

export class Db {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      -- Крім прогону, у БД пише збирач оцінок (feedback-cli.ts): чекати, а не падати з «database is locked»
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS listings (
        source TEXT NOT NULL,
        id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        price REAL,
        price_text TEXT NOT NULL DEFAULT '',
        price_prev REAL,
        price_changed INTEGER NOT NULL DEFAULT 0,
        location TEXT NOT NULL DEFAULT '',
        posted_date TEXT,
        raw_text TEXT,
        photos_json TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        status TEXT NOT NULL,
        reject_reason TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        text_result_json TEXT,
        photo_result_json TEXT,
        notified_at TEXT,
        city TEXT NOT NULL DEFAULT 'Poprad',
        photo_retry INTEGER NOT NULL DEFAULT 0,
        requested INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source, id)
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        seen INTEGER NOT NULL DEFAULT 0,
        new_count INTEGER NOT NULL DEFAULT 0,
        matched INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        city TEXT NOT NULL DEFAULT 'Poprad'
      );
      CREATE TABLE IF NOT EXISTS price_history (
        n INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        id TEXT NOT NULL,
        price REAL NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS price_history_listing ON price_history (source, id);
      -- Видалені з сайту оголошення з вердиктом: щоб упізнати повторну публікацію (findRepost)
      CREATE TABLE IF NOT EXISTS removed (
        source TEXT NOT NULL,
        id TEXT NOT NULL,
        city TEXT NOT NULL,
        price REAL NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        reject_reason TEXT,
        text_result_json TEXT,
        photo_result_json TEXT,
        removed_at TEXT NOT NULL,
        PRIMARY KEY (source, id)
      );
      CREATE TABLE IF NOT EXISTS link_requests (
        source TEXT NOT NULL,
        id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        url TEXT NOT NULL,
        at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at TEXT NOT NULL,
        warned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source, id, message_id)
      );
      CREATE TABLE IF NOT EXISTS feedback (
        source TEXT NOT NULL,
        id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        vote INTEGER NOT NULL,
        at TEXT NOT NULL,
        city TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        price REAL,
        text_score REAL,
        photo_score REAL,
        summary TEXT,
        facts TEXT,
        PRIMARY KEY (source, id, user_id)
      );
    `);
    // Міграція: колонка city з'явилась пізніше — старі записи (усі з Попраду) отримують default
    // (SwiftBar і heartbeat рахують запуски лише свого міста — тому city є і в runs)
    for (const table of ['listings', 'runs']) this.addColumn(table, 'city', `TEXT NOT NULL DEFAULT '${DEFAULT_CITY.name}'`);
    this.addColumn('listings', 'photo_retry', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('listings', 'requested', 'INTEGER NOT NULL DEFAULT 0');
    if (this.addColumn('feedback', 'facts', 'TEXT')) this.fillVoteFacts();
  }

  /** true — колонку щойно додано. */
  private addColumn(table: string, column: string, definition: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (cols.some((c) => c.name === column)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }

  /**
   * Чи ще не було жодного оголошення з пошуку цього джерела (у цьому місті, якщо задано). Додані за посиланням не рахуються:
   * інакше одне посилання скасувало б FIRST_RUN_LIMIT і перший прогін аналізував би весь пошук.
   */
  isEmpty(source: string, city?: string): boolean {
    const row = (city === undefined
      ? this.db.prepare('SELECT COUNT(*) AS n FROM listings WHERE source = ? AND requested = 0').get(source)
      : this.db.prepare('SELECT COUNT(*) AS n FROM listings WHERE source = ? AND city = ? AND requested = 0').get(source, city)) as { n: number };
    return row.n === 0;
  }

  get(source: string, id: string): ListingRow | undefined {
    return this.db.prepare('SELECT * FROM listings WHERE source = ? AND id = ?').get(source, id) as
      | ListingRow
      | undefined;
  }

  insertSummary(s: ListingSummary, status: Status, city: string = DEFAULT_CITY.name, { requested = false } = {}) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO listings (source, id, city, url, title, price, price_text, location, posted_date, first_seen, last_seen, status, requested)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.source, s.id, city, s.url, s.title, s.price, s.priceText, s.location, s.date, ts, ts, status, requested ? 1 : 0);
  }

  /** Оновлює last_seen; якщо ціна змінилась — повертає оголошення в обробку. */
  touch(s: ListingSummary, row: ListingRow): { priceChanged: boolean } {
    const priceChanged = row.price_text !== s.priceText;
    if (priceChanged) {
      // Історія починається з першої побаченої зміни: стара ціна діяла від first_seen
      if (this.priceHistory(s.source, s.id).length === 0) this.recordPrice(s.source, s.id, row.price, row.first_seen);
      this.recordPrice(s.source, s.id, s.price, now());
      this.db
        .prepare(
          `UPDATE listings SET last_seen = ?, title = ?, posted_date = ?, price_prev = price, price = ?, price_text = ?,
             price_changed = 1, status = 'new', attempts = 0, error = NULL
           WHERE source = ? AND id = ?`,
        )
        .run(now(), s.title, s.date, s.price, s.priceText, s.source, s.id);
    } else {
      this.db
        .prepare('UPDATE listings SET last_seen = ?, title = ?, posted_date = ? WHERE source = ? AND id = ?')
        .run(now(), s.title, s.date, s.source, s.id);
    }
    return { priceChanged };
  }

  /** «Немає фото» → знову в обробку, один раз за життя оголошення: якщо фото на сторінці так і немає, вдруге не беремо. */
  requeueForPhotos(source: string, id: string) {
    this.db
      .prepare(`UPDATE listings SET status = 'new', attempts = 0, error = NULL, photo_retry = 1 WHERE source = ? AND id = ?`)
      .run(source, id);
  }

  saveDetails(l: Listing) {
    this.db
      .prepare(
        `UPDATE listings SET title = ?, price = ?, price_text = ?, location = ?, posted_date = ?, raw_text = ?, photos_json = ?
         WHERE source = ? AND id = ?`,
      )
      .run(l.title, l.price, l.priceText, l.location, l.date, l.description, JSON.stringify(l.photoUrls), l.source, l.id);
  }

  saveTextResult(source: string, id: string, result: unknown) {
    this.db
      .prepare('UPDATE listings SET text_result_json = ? WHERE source = ? AND id = ?')
      .run(JSON.stringify(result), source, id);
  }

  savePhotoResult(source: string, id: string, result: unknown) {
    this.db
      .prepare('UPDATE listings SET photo_result_json = ? WHERE source = ? AND id = ?')
      .run(result === null ? null : JSON.stringify(result), source, id);
  }

  setStatus(source: string, id: string, status: Status, extra: { reason?: string; error?: string; countAttempt?: boolean } = {}) {
    this.db
      .prepare(
        `UPDATE listings SET status = ?, reject_reason = ?, error = ?,
           attempts = attempts + ?
         WHERE source = ? AND id = ?`,
      )
      .run(status, extra.reason ?? null, extra.error ?? null, status === 'pending_analysis' && extra.countAttempt !== false ? 1 : 0, source, id);
  }

  /** Кандидати в двійники з інших джерел: те саме місто й ціна, є текст і остаточний вердикт (src/dedup.ts). */
  twinCandidates(source: string, city: string, price: number): ListingRow[] {
    return this.db
      .prepare(
        `SELECT * FROM listings WHERE source != ? AND city = ? AND price = ? AND raw_text IS NOT NULL
           AND status IN ('matched', 'notified', 'rejected') ORDER BY first_seen`,
      )
      .all(source, city, price) as unknown as ListingRow[];
  }

  /**
   * Старі оголошення того самого сайту, міста й ціни з вердиктом — чи не повторна це публікація (findRepost): ті, що ще в
   * БД, і вже видалені (`removed: true`; серед них може бути й те саме оголошення, якщо воно повернулось під своїм ID).
   */
  repostCandidates(source: string, id: string, city: string, price: number): KnownListing[] {
    const removed = this.db
      .prepare(
        `SELECT r.*, '' AS url FROM removed r WHERE source = ? AND city = ? AND price = ?
           AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.source = r.source AND l.id = r.id AND l.id != ?) ORDER BY removed_at`,
      )
      .all(source, city, price, id) as unknown as KnownListing[];
    return [...removed.map((r) => ({ ...r, removed: true })), ...this.liveCandidates(source, id, city, price)];
  }

  private liveCandidates(source: string, id: string, city: string, price: number): ListingRow[] {
    return this.db
      .prepare(
        `SELECT * FROM listings WHERE source = ? AND id != ? AND city = ? AND price = ? AND raw_text IS NOT NULL
           AND status IN ('matched', 'notified', 'rejected') ORDER BY first_seen`,
      )
      .all(source, id, city, price) as unknown as ListingRow[];
  }

  /**
   * Дублікат підхожого оголошення (з іншого сайту або зниклого старого з цього ж): бере оцінки двійника і стає `notified` без окремого повідомлення.
   * reject_reason = примітка «дублікат <source>:<id>» (не причина відмови — лише слід, звідки оцінки).
   */
  markDuplicateMatch(source: string, id: string, twin: Pick<ListingRow, 'text_result_json' | 'photo_result_json'>, note: string) {
    this.db
      .prepare(
        `UPDATE listings SET status = 'notified', notified_at = ?, price_changed = 0, error = NULL, reject_reason = ?,
           text_result_json = ?, photo_result_json = ?
         WHERE source = ? AND id = ?`,
      )
      .run(now(), note, twin.text_result_json, twin.photo_result_json, source, id);
  }

  private recordPrice(source: string, id: string, price: number | null, at: string) {
    if (price === null || this.priceHistory(source, id).at(-1)?.price === price) return;
    this.db.prepare('INSERT INTO price_history (source, id, price, at) VALUES (?, ?, ?, ?)').run(source, id, price, at);
  }

  /** Ціни від найстарішої; порожньо, якщо ціна не змінювалась (або змінилась ще до появи історії). */
  priceHistory(source: string, id: string): PricePoint[] {
    return this.db.prepare('SELECT price, at FROM price_history WHERE source = ? AND id = ? ORDER BY n').all(source, id) as unknown as PricePoint[];
  }

  /**
   * Видаляє оголошення з БД (сторінка більше не відкривається) і запам'ятовує його текст, ціну й вердикт у `removed`.
   * Підійшло, але не надіслане (`matched`) не запам'ятовуємо: інакше про повторну публікацію ніхто не дізнався б.
   * `remember: false` — запис замінено новою публікацією. Фото на диску прибирає викликач.
   */
  remove(source: string, id: string, { remember = true } = {}) {
    this.transaction(() => {
      const row = this.get(source, id);
      if (!row) return;
      this.db.prepare('DELETE FROM listings WHERE source = ? AND id = ?').run(source, id);
      this.db.prepare('DELETE FROM removed WHERE source = ? AND id = ?').run(source, id);
      const fingerprint = textFingerprint(row.raw_text ?? '');
      const known = (row.status === 'notified' || row.status === 'rejected') && row.price !== null && fingerprint.length >= MIN_FINGERPRINT;
      if (remember && known) {
        this.db
          .prepare(
            `INSERT INTO removed (source, id, city, price, fingerprint, status, reject_reason, text_result_json, photo_result_json, removed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(source, id, row.city, row.price, fingerprint, row.status, row.reject_reason, row.text_result_json, row.photo_result_json, now());
      } else {
        this.db.prepare('DELETE FROM price_history WHERE source = ? AND id = ?').run(source, id);
      }
    });
  }

  /** Запис із `removed` використано новою публікацією: удруге він нічого не має приховувати. */
  forgetRemoved(source: string, id: string) {
    this.db.prepare('DELETE FROM removed WHERE source = ? AND id = ?').run(source, id);
  }

  /** Забуває видалені понад REMOVED_KEEP_DAYS тому разом з історією цін; повертає їх кількість. */
  forgetOldRemoved(at: Date = new Date()): number {
    const before = new Date(at.getTime() - REMOVED_KEEP_DAYS * 86_400_000).toISOString();
    return this.transaction(() => {
      const n = Number(this.db.prepare('DELETE FROM removed WHERE removed_at < ?').run(before).changes);
      this.db.exec(`DELETE FROM price_history WHERE NOT EXISTS (SELECT 1 FROM listings l WHERE l.source = price_history.source AND l.id = price_history.id)
        AND NOT EXISTS (SELECT 1 FROM removed r WHERE r.source = price_history.source AND r.id = price_history.id)`);
      return n;
    });
  }

  /** Повторна публікація продовжує історію цін старої. */
  movePriceHistory(source: string, from: string, to: string) {
    this.db.prepare('UPDATE price_history SET id = ? WHERE source = ? AND id = ?').run(to, source, from);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Остання оцінка людини перекриває попередню. */
  saveVote(source: string, id: string, userId: number, vote: 1 | -1) {
    const row = this.get(source, id);
    const score = (json: string | null | undefined) => (json ? ((JSON.parse(json) as { score?: number } | null)?.score ?? null) : null);
    const summary = row?.text_result_json ? ((JSON.parse(row.text_result_json) as { summary_uk?: string }).summary_uk ?? null) : null;
    this.db
      .prepare(
        `INSERT INTO feedback (source, id, user_id, vote, at, city, title, url, price, text_score, photo_score, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (source, id, user_id) DO UPDATE SET vote = excluded.vote, at = excluded.at`,
      )
      .run(source, id, userId, vote, now(), row?.city ?? '', row?.title ?? id, row?.url ?? '', row?.price ?? null,
        score(row?.text_result_json), score(row?.photo_result_json), summary);
    this.fillVoteFacts();
  }

  /** Дописує факти до оцінок, поки оголошення ще в БД. */
  private fillVoteFacts() {
    this.db.exec(`UPDATE feedback SET facts = (SELECT json_extract(l.text_result_json, '$.extracted') FROM listings l
      WHERE l.source = feedback.source AND l.id = feedback.id) WHERE facts IS NULL`);
  }

  /** Повторний виклик (Telegram віддав те саме повідомлення ще раз) нічого не змінює. */
  addLink(source: string, id: string, url: string, messageId: number) {
    this.db
      .prepare('INSERT OR IGNORE INTO link_requests (source, id, message_id, url, at, next_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(source, id, messageId, url, now(), now());
  }

  /** Посилання, які пора перевірити, у порядку надходження. */
  dueLinks(): LinkRequest[] {
    return this.db.prepare('SELECT * FROM link_requests WHERE next_at <= ? ORDER BY at, rowid').all(now()) as unknown as LinkRequest[];
  }

  /** Наступна спроба через `ms`. `req.attempts` — кількість спроб до цієї. */
  postponeLink(req: LinkRequest, ms: number, { countAttempt }: { countAttempt: boolean }) {
    this.db
      .prepare('UPDATE link_requests SET next_at = ?, attempts = ? WHERE source = ? AND id = ? AND message_id = ?')
      .run(new Date(Date.now() + ms).toISOString(), req.attempts + (countAttempt ? 1 : 0), req.source, req.id, req.message_id);
  }

  markLinkWarned(req: LinkRequest) {
    this.db.prepare('UPDATE link_requests SET warned = 1 WHERE source = ? AND id = ? AND message_id = ?').run(req.source, req.id, req.message_id);
  }

  finishLink(req: LinkRequest) {
    this.db.prepare('DELETE FROM link_requests WHERE source = ? AND id = ? AND message_id = ?').run(req.source, req.id, req.message_id);
  }

  votes(): VoteRow[] {
    return this.db.prepare('SELECT * FROM feedback ORDER BY at').all() as unknown as VoteRow[];
  }

  voteCounts(source: string, id: string): { up: number; down: number } {
    return {
      ...(this.db.prepare('SELECT coalesce(sum(vote = 1), 0) AS up, coalesce(sum(vote = -1), 0) AS down FROM feedback WHERE source = ? AND id = ?')
        .get(source, id) as { up: number; down: number }),
    };
  }

  /**
   * Лише для matched: відправка йде у фоні, і поки повідомлення чекало в черзі Telegram, пошук міг побачити нову ціну
   * й повернути оголошення в обробку (`new`) — такий статус не затираємо. `priceText` — ціна в надісланому повідомленні:
   * якщо в БД уже інша, оголошення встигли переоцінити, і про нову ціну ще треба повідомити.
   */
  markNotified(source: string, id: string, priceText?: string) {
    this.db
      .prepare(`UPDATE listings SET status = 'notified', notified_at = ?, price_changed = 0 WHERE source = ? AND id = ? AND status = 'matched'
           AND price_text = coalesce(?, price_text)`)
      .run(now(), source, id, priceText ?? null);
  }

  /**
   * Підхожі, але ще не надіслані (після dry-run або збою Telegram) — лише з указаного міста. Рішує лише статус:
   * notified_at може лишитись від попереднього надсилання (ціна змінилась → знову matched → Telegram не прийняв).
   */
  unsentMatches(city: string = DEFAULT_CITY.name): ListingRow[] {
    return this.db
      .prepare(`SELECT * FROM listings WHERE status = 'matched' AND city = ? ORDER BY first_seen`)
      .all(city) as unknown as ListingRow[];
  }

  /** Підхожі оголошення, які ще є в пошуку (бачили після вказаного моменту). */
  activeMatches(seenSinceIso: string, city: string = DEFAULT_CITY.name): ListingRow[] {
    return this.db
      .prepare(
        `SELECT * FROM listings WHERE status IN ('matched', 'notified') AND last_seen >= ? AND city = ?
           AND text_result_json IS NOT NULL AND photo_result_json IS NOT NULL`,
      )
      .all(seenSinceIso, city) as unknown as ListingRow[];
  }

  /** Оголошення зі збереженим описом і текстовою оцінкою — для доаналізу (backfill-extras). */
  analyzedWithText(): ListingRow[] {
    return this.db
      .prepare(`SELECT * FROM listings WHERE raw_text IS NOT NULL AND raw_text != '' AND text_result_json IS NOT NULL ORDER BY first_seen`)
      .all() as unknown as ListingRow[];
  }

  /** Оголошення, які вичерпали спроби аналізу і більше не беруться в чергу. */
  stuckCount(city: string, maxAttempts: number): number {
    const row = this.db
      .prepare(`SELECT count(*) AS n FROM listings WHERE city = ? AND status IN ('new', 'pending_analysis') AND attempts >= ?`)
      .get(city, maxAttempts) as { n: number };
    return row.n;
  }

  /** Скільки оголошень міста досі відкладені першим запуском (skipped_initial). */
  skippedInitialCount(city: string): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM listings WHERE city = ? AND status = 'skipped_initial'`).get(city) as { n: number }).n;
  }

  /** Оголошення міста, яких не було в пошуку з моменту `sinceIso` (для звірки --sync). */
  notSeenSince(sinceIso: string, city: string = DEFAULT_CITY.name): ListingRow[] {
    return this.db
      .prepare('SELECT * FROM listings WHERE city = ? AND last_seen < ? ORDER BY last_seen')
      .all(city, sinceIso) as unknown as ListingRow[];
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  startRun(city: string = DEFAULT_CITY.name): number {
    return Number(this.db.prepare('INSERT INTO runs (started_at, city) VALUES (?, ?)').run(now(), city).lastInsertRowid);
  }

  finishRun(runId: number, stats: { seen: number; newCount: number; matched: number; error?: string }) {
    this.db
      .prepare('UPDATE runs SET finished_at = ?, seen = ?, new_count = ?, matched = ?, error = ? WHERE id = ?')
      .run(now(), stats.seen, stats.newCount, stats.matched, stats.error ?? null, runId);
  }

  /**
   * Прогони без finished_at від попередніх процесів (убито, Mac вимкнувся) — «перервано». Викликати, лише тримаючи lock
   * і до startRun: тоді жоден із них уже не працює. Коли саме обірвався, невідомо, тож finished_at = started_at.
   */
  markInterrupted(): number {
    return Number(
      this.db.prepare(`UPDATE runs SET finished_at = started_at, error = coalesce(error || '; ', '') || 'перервано' WHERE finished_at IS NULL`).run().changes,
    );
  }

  /** Останній прогін міста, зокрема той, що ще йде. */
  lastRun(city: string): RunRow | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE city = ? ORDER BY id DESC LIMIT 1').get(city) as RunRow | undefined;
  }

  /**
   * Останній прогін міста, який дійшов до кінця й бачив пошук. Перерваний міг побачити лише частину сайтів — не годиться.
   * Пошук одного з сайтів упав (тексти помилок — Runner.collect) → краще попередній прогін: за цим квартири того сайту зникли б із топу.
   */
  lastFullRun(city: string): RunRow | undefined {
    return this.db
      .prepare(`SELECT * FROM runs WHERE city = ? AND finished_at IS NOT NULL AND seen > 0 AND coalesce(error, '') NOT LIKE '%перервано%'
           ORDER BY coalesce(error, '') LIKE '% пошук: %' OR coalesce(error, '') LIKE '%: 0 оголошень%', id DESC LIMIT 1`)
      .get(city) as RunRow | undefined;
  }

  matchedCount(city: string): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM listings WHERE status IN ('matched', 'notified') AND city = ?`).get(city) as { n: number }).n;
  }

  /** Статистика запусків міста після вказаного моменту — для heartbeat. */
  runStatsSince(sinceIso: string, city: string = DEFAULT_CITY.name) {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS runs, COALESCE(MAX(seen), 0) AS seen, COALESCE(SUM(new_count), 0) AS new_count,
           COALESCE(SUM(matched), 0) AS matched, SUM(error IS NOT NULL) AS errors
         FROM runs WHERE started_at >= ? AND city = ?`,
      )
      .get(sinceIso, city) as { runs: number; seen: number; new_count: number; matched: number; errors: number };
  }

  close() {
    this.db.close();
  }
}
