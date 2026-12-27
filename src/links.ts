import { join } from 'node:path';
import { analyzePhotos, analyzeText, isUnfurnished } from './analyze/index.ts';
import { PhotoResultSchema, TextResultSchema, type PhotoResult, type TextResult } from './analyze/schemas.ts';
import { CITIES, getCity, type City } from './cities.ts';
import { ClaudeAuthError, claudeAuthFailed, ClaudeLimitError, pinSonnet } from './claude.ts';
import type { Db, LinkRequest, ListingRow } from './db.ts';
import { isDuplicateNote } from './dedup.ts';
import { envInt } from './env.ts';
import { tasteExamples } from './feedback.ts';
import { HttpError } from './http.ts';
import { downloadPhotos, listPhotos, MAX_PHOTOS, photoDir } from './photos.ts';
import { AUTH_HINT, describeProblem } from './problems.ts';
import { readSettingsFile, resolveBudget, resolveCityKey, resolveEfforts, resolveModels, resolveSonnetId, settingsFile, type EffortChoice, type ModelChoice } from './settings.ts';
import { appendShortlist } from './shortlist.ts';
import { sources as allSources } from './sources/index.ts';
import type { Listing, SourceAdapter } from './sources/types.ts';
import { buildCaption, pickPhotos, voteTarget, type Notifier } from './telegram.ts';
import { NO_PHOTOS, photoRejection, textRejection } from './verdict.ts';

/**
 * Посилання, кинуті в чат: на кожне — повний результат (текст і фото), навіть якщо квартира не за критеріями.
 * Посилання збирає collectFeedback (feedback.ts) у чергу link_requests; тут вона обробляється.
 */
export interface LinkOptions {
  sources: SourceAdapter[];
  dataDir: string;
  shortlist: string;
  models: ModelChoice;
  efforts: EffortChoice;
  photoScoreMin: number;
  /** Місто, якщо з локації оголошення його не видно. */
  city: City;
  budgetFor: (city: City) => number | undefined;
  log: (msg: string) => void;
}

/** Ті самі налаштування, що й у прогону: env і data/settings.env. */
export function linkOptions(dataDir: string, shortlist: string, log: (msg: string) => void): LinkOptions {
  const file = readSettingsFile(settingsFile(dataDir));
  pinSonnet(resolveSonnetId(file));
  return {
    sources: allSources, dataDir, shortlist, log,
    models: resolveModels({ file }), efforts: resolveEfforts({ file }),
    photoScoreMin: envInt('PHOTO_SCORE_MIN', 5, 1, 10),
    city: getCity(resolveCityKey({ file })), budgetFor: (city) => resolveBudget(city.key, file),
  };
}

const RETRY_MS = 5 * 60_000;
const LIMIT_RETRY_MS = 30 * 60_000;
const MAX_TRIES = 3;
/** Ліміт Claude спроб не витрачає, але довше за добу не чекаємо. */
const GIVE_UP_MS = 24 * 3600_000;

const plain = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
/** Місто з локації оголошення — цілим словом: «Popradská, Košice» — це Košice. Невідоме → `fallback`. */
export const cityOf = (location: string, fallback: City): City =>
  Object.values(CITIES).find((c) => new RegExp(`\\b${plain(c.name)}\\b`).test(plain(location))) ?? fallback;

const cityByName = (name: string, fallback: City) => Object.values(CITIES).find((c) => c.name === name) ?? fallback;

const parsed = <T>(schema: { safeParse(v: unknown): { success: boolean; data?: T } }, json: string | null): T | null =>
  (json ? schema.safeParse(JSON.parse(json)).data : null) ?? null;

const photoUrlsOf = (row: ListingRow): string[] => (row.photos_json ? (JSON.parse(row.photos_json) as string[]) : []);

/** Вердикт у БД остаточний; `new` зі старими оцінками (змінилась ціна) — ні. */
const assessed = (row: ListingRow | undefined): row is ListingRow =>
  !!row && ['notified', 'matched', 'rejected'].includes(row.status) && parsed(TextResultSchema, row.text_result_json) !== null;

/** Що саме не так, для блоку «Не за критеріями»; порожньо — підходить. */
export function mismatches(row: ListingRow, text: TextResult, photo: PhotoResult | null, scoreMin: number): string[] {
  const out: string[] = [];
  if (text.verdict === 'no') {
    const failed = (text.must_have ?? []).filter((m) => m.met === false).map((m) => `${m.requirement} — ${m.evidence}`);
    const flagged = text.red_flags.filter((f) => f.startsWith('Не виконано: ')).map((f) => f.slice('Не виконано: '.length));
    out.push(...(failed.length ? failed : flagged.length ? flagged : [...text.reasons, ...text.red_flags].slice(0, 2)));
  }
  if (!photo && photoUrlsOf(row).length === 0) out.push(NO_PHOTOS);
  if (photo && photo.score < scoreMin) out.push(`фото ${photo.score}/10 (поріг ${scoreMin}): ${photo.summary_uk}`);
  if (photo?.furnished === 'no') out.push('на фото квартира без меблів');
  // Надіслані ще до появи цієї вимоги
  else if (text.verdict !== 'no' && isUnfurnished(text)) out.push('квартира без меблів');
  // Відхилено за правилами, яких уже немає (напр., змінився поріг), — показуємо записану причину
  if (!out.length && row.status === 'rejected' && row.reject_reason) out.push(row.reject_reason);
  return out;
}

export class LinkChecker {
  constructor(private db: Db, private notifier: Notifier, private o: LinkOptions) {}

  /**
   * Обробляє чергу. `siteFree()` — чи можна зараз ходити на сайти (не йде прогін): перевіряється перед кожним посиланням,
   * бо черга запитів http.ts — лише в межах процесу. Готове в БД надсилається незалежно від цього.
   */
  async drain(siteFree: () => boolean): Promise<void> {
    for (const req of this.db.dueLinks()) {
      if (!this.ready(req) && !siteFree()) {
        this.o.log(`посилання ${req.source}:${req.id}: чекає, поки завершиться прогін`);
        continue;
      }
      await this.handle(req);
    }
  }

  /** Є все: оцінки в БД і фото на диску. `matched` не чіпаємо під час прогону — він саме може його надсилати. */
  private ready(req: LinkRequest): boolean {
    const row = this.db.get(req.source, req.id);
    if (!assessed(row) || row.status === 'matched') return false;
    if (photoUrlsOf(row).length === 0) return true;
    return parsed(PhotoResultSchema, row.photo_result_json) !== null && listPhotos(photoDir(this.o.dataDir, row.source, row.id)).length > 0;
  }

  private async handle(req: LinkRequest) {
    const say = (msg: string) => this.o.log(`посилання ${req.source}:${req.id} ${msg}`);
    // Спробу записуємо наперед: якщо процес уб'ють, посилання не крутитиметься щохвилини без кінця
    this.db.postponeLink(req, RETRY_MS, { countAttempt: true });
    const stage = { now: 'сторінка' as 'сторінка' | 'текст' | 'фото' | 'Telegram' };
    try {
      await this.check(req, stage, say);
      this.db.finishLink(req);
    } catch (err) {
      say(`→ ${stage.now}: ${(err as Error).message}`);
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) {
        await this.finish(req, '🗑 Цього оголошення на сайті вже немає');
      } else if (err instanceof ClaudeLimitError && Date.now() - Date.parse(req.at) < GIVE_UP_MS) {
        this.db.postponeLink(req, LIMIT_RETRY_MS, { countAttempt: false });
        const why = err instanceof ClaudeAuthError || claudeAuthFailed() ? `🔑 ${AUTH_HINT}` : '⚠️ Ліміт підписки Claude вичерпано';
        await this.warnOnce(req, `${why}. Перевірю це оголошення, щойно Claude запрацює.`);
      } else {
        const why = stage.now === 'Telegram' ? 'Telegram не прийняв повідомлення' : describeProblem(stage.now, err, req.source);
        if (err instanceof ClaudeLimitError || req.attempts + 1 >= MAX_TRIES) await this.finish(req, `❌ Не вдалося перевірити оголошення: ${why}`);
        else await this.warnOnce(req, `⏳ Поки не вдалося: ${why}. Спробую ще раз за кілька хвилин.`);
      }
    }
  }

  private reply(req: LinkRequest, text: string) {
    return this.notifier.sendMessage(`${text}\n${req.url}`, { replyTo: req.message_id }).catch((err: Error) => this.o.log(`відповідь не надіслано: ${err.message}`));
  }

  private async finish(req: LinkRequest, text: string) {
    await this.reply(req, text);
    this.db.finishLink(req);
  }

  private async warnOnce(req: LinkRequest, text: string) {
    if (req.warned) return;
    await this.reply(req, text);
    this.db.markLinkWarned(req);
  }

  private async check(req: LinkRequest, stage: { now: string }, say: (msg: string) => void) {
    const known = this.db.get(req.source, req.id);
    const fromDb = assessed(known);
    const { row, text, photo } = fromDb ? await this.complete(known, stage, say) : await this.analyze(req, known, stage, say);

    stage.now = 'Telegram';
    const history = this.db.priceHistory(row.source, row.id);
    const bad = mismatches(row, text, photo, this.o.photoScoreMin);
    const notes = [
      fromDb ? `🗄 Уже було в базі, востаннє бачив ${new Date(row.last_seen).toLocaleDateString('uk-UA')}` : null,
      !photo && photoUrlsOf(row).length ? '📷 Фото не завантажились — оцінено лише текст' : null,
    ].filter((n): n is string => n !== null);
    const caption = buildCaption(row, text, photo, history, { mismatches: bad, notes });
    const dir = photoDir(this.o.dataDir, row.source, row.id);
    // Оцінка дубліката — від двійника: номери найкращих фото стосуються його фото, а не цих
    const best = isDuplicateNote(row.reject_reason) ? undefined : photo?.best_photos;
    await this.notifier.sendListing(caption, pickPhotos(dir, listPhotos(dir), best), voteTarget({ row, text }), req.message_id);
    if (row.status === 'matched' && photo) {
      this.db.markNotified(row.source, row.id, row.price_text);
      appendShortlist(this.o.shortlist, row, text, photo, buildCaption(row, text, photo, history));
    }
    say(`→ надіслано${bad.length ? ` (не за критеріями: ${bad.join('; ')})` : ' (підходить)'}`);
  }

  /** Оцінене раніше: вердикт не міняємо, лише добираємо, чого бракує (відхилене за текстом фото не оцінювало). */
  private async complete(row: ListingRow, stage: { now: string }, say: (msg: string) => void) {
    const text = parsed(TextResultSchema, row.text_result_json)!;
    let photo = parsed(PhotoResultSchema, row.photo_result_json);
    const urls = photoUrlsOf(row);
    if (urls.length) {
      stage.now = 'фото';
      const dir = photoDir(this.o.dataDir, row.source, row.id);
      const onDisk = listPhotos(dir);
      const files = onDisk.length ? onDisk : await downloadPhotos(urls, dir);
      if (!photo && files.length) {
        const listing: Listing = {
          source: row.source, id: row.id, url: row.url, title: row.title, price: row.price, priceText: row.price_text,
          location: row.location, date: row.posted_date, description: row.raw_text ?? '', photoUrls: urls,
        };
        photo = await this.photos(listing, text, files, cityByName(row.city, this.o.city), say);
      }
    }
    return { row, text, photo };
  }

  /** Нове (або ще не оцінене): сторінка → текст → фото. Фото оцінюємо й тоді, коли текст не за критеріями. */
  private async analyze(req: LinkRequest, known: ListingRow | undefined, stage: { now: string }, say: (msg: string) => void) {
    const source = this.o.sources.find((s) => s.name === req.source);
    if (!source) throw new Error(`невідоме джерело ${req.source}`);
    const { source: name, id } = req;
    let listing = await source.fetchListing({
      source: name, id, url: known?.url ?? req.url, title: known?.title ?? '', price: known?.price ?? null, priceText: known?.price_text ?? '',
      location: known?.location ?? '', date: known?.posted_date ?? null, isTop: false,
    });
    if (!listing.priceText && known) listing = { ...listing, price: known.price, priceText: known.price_text };
    const city = known ? cityByName(known.city, this.o.city) : cityOf(listing.location, this.o.city);
    // Запис з'являється лише після вдалого завантаження сторінки — хибне посилання сліду в БД не лишає
    if (!known) this.db.insertSummary({ ...listing, isTop: false }, 'new', city.name, { requested: true });
    this.db.saveDetails(listing);
    say(`сторінку отримано (${city.name}): ${listing.priceText || 'ціна ?'}, фото ${listing.photoUrls.length}`);

    stage.now = 'текст';
    const priceChange = known?.price_changed ? { from: known.price_prev, to: listing.price } : undefined;
    const text = await analyzeText(listing, priceChange, city.name, this.o.models.text, this.o.efforts.text, say, tasteExamples(this.db.votes()), this.o.budgetFor(city));
    this.db.saveTextResult(name, id, text);

    stage.now = 'фото';
    let photo: PhotoResult | null = null;
    if (listing.photoUrls.length === 0) {
      this.db.savePhotoResult(name, id, null);
    } else {
      const files = await downloadPhotos(listing.photoUrls, photoDir(this.o.dataDir, name, id));
      if (files.length) photo = await this.photos(listing, text, files, city, say);
    }
    const reason = textRejection(text) ?? (photo ? photoRejection(text, photo, this.o.photoScoreMin) : listing.photoUrls.length ? null : NO_PHOTOS);
    if (reason) this.db.setStatus(name, id, 'rejected', { reason });
    else if (photo) this.db.setStatus(name, id, 'matched');
    else this.db.setStatus(name, id, 'pending_analysis', { error: 'фото не завантажились' });
    return { row: this.db.get(name, id)!, text, photo };
  }

  private async photos(listing: Listing, text: TextResult, files: string[], city: City, say: (msg: string) => void): Promise<PhotoResult> {
    const dir = photoDir(this.o.dataDir, listing.source, listing.id);
    const photo = await analyzePhotos(listing, text, dir, files.slice(0, MAX_PHOTOS), this.o.models.photo, this.o.efforts.photo, city.name, say, this.o.budgetFor(city));
    this.db.savePhotoResult(listing.source, listing.id, photo);
    return photo;
  }
}

/** Замок «посилання обробляються»: один обробник; прогін чекає на нього, перш ніж іти на сайти. */
export const linksLock = (dataDir: string) => join(dataDir, 'links.lock');
