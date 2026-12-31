import { isUnfurnished } from './analyze/index.ts';
import { PhotoResultSchema, TextResultSchema } from './analyze/schemas.ts';
import type { Db, ListingRow } from './db.ts';
import { duplicateOf } from './dedup.ts';
import { isReserved, looksSameFlat, mixScore, rankTop, topKey, withinPrice, type MixedItem, type MixMode, type RankedListing } from './telegram.ts';

/** Кандидати в топ міста за балами: підхожі, які бачили в пошуку після `since`, з меблями і в межах ціни. */
export function topCandidates(db: Db, city: string, since: string, priceMax: number): RankedListing[] {
  const items = db.activeMatches(since, city).flatMap((row) => {
    const text = TextResultSchema.safeParse(JSON.parse(row.text_result_json!));
    const photo = PhotoResultSchema.safeParse(JSON.parse(row.photo_result_json!));
    if (!text.success || !photo.success) return [];
    // Надіслані раніше квартири без меблів (до появи цієї вимоги) у топ не беремо
    return isUnfurnished(text.data, photo.data) ? [] : [{ row, text: text.data, photo: photo.data, history: db.priceHistory(row.source, row.id) }];
  }).filter((item) => withinPrice(item, priceMax));
  return rankTop(items, items.length);
}

/**
 * Перші `n` із кандидатів; та сама квартира на двох сайтах (позначка «дублікат …» або looksSameFlat) займає одне місце.
 * `stillThere` — перевірка сторінки (прогін); не задано — віримо БД (топ на вимогу на сайти не ходить).
 */
export async function pickTop(ranked: RankedListing[], n: number, stillThere?: (row: ListingRow) => Promise<boolean>): Promise<RankedListing[]> {
  const byKey = new Map(ranked.map((i) => [topKey(i.row), i.row]));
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
  for (const item of ranked) {
    if (top.length >= n) break;
    if (shown.has(flatKey(item.row)) || top.some((t) => looksSameFlat(t, item))) continue;
    if (stillThere && !(await stillThere(item.row))) continue;
    shown.add(flatKey(item.row));
    top.push(item);
  }
  return top;
}

/** Місту, що має в спільному топі менше місць, показуємо найкращі квартири поза топом — разом до стількох. */
const CITY_MIN = 2;

/**
 * Спільний топ кількох міст (mixScore), лише з БД. У кожного міста свої межа ціни й останній прогін.
 * Квот немає: після перших `n` ідуть найкращі з міст, яких у топі мало, зі справжнім загальним місцем.
 * Та сама квартира на двох сайтах прибирається в межах міста, до злиття: looksSameFlat міст не порівнює.
 */
export async function mixedTop(db: Db, cities: { name: string; since: string; priceMax: number }[], n: number, mode: MixMode): Promise<MixedItem[]> {
  const all: Omit<MixedItem, 'rank'>[] = [];
  for (const { name, since, priceMax } of cities) {
    const flats = await pickTop(topCandidates(db, name, since, priceMax), Infinity);
    all.push(...flats.map((item) => ({ item, score: mixScore(item, priceMax, mode) })));
  }
  const reserved = ({ item }: (typeof all)[number]) => Number(isReserved(item.text.extracted));
  const shown = new Map<string, number>();
  return all
    .sort((a, b) => reserved(a) - reserved(b) || b.score.value - a.score.value || b.item.photo.score - a.item.photo.score)
    .map((x, i) => ({ ...x, rank: i + 1 }))
    .filter(({ item, rank }) => {
      const count = shown.get(item.row.city) ?? 0;
      if (rank > n && count >= CITY_MIN) return false;
      shown.set(item.row.city, count + 1);
      return true;
    });
}
