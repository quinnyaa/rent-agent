import type { ListingRow } from './db.ts';
import type { Listing } from './sources/types.ts';

/**
 * Дублікати між сайтами: агенції публікують ту саму квартиру і на bazos, і на nehnutelnosti.
 * Дублікатом вважається лише безсумнівний випадок — та сама ціна і той самий текст оголошення
 * (з точністю до пробілів, регістру, діакритики й контактів). Між сайтами один із текстів може мати щось понад
 * інший (sameTextAcrossSites). Будь-який сумнів → не дублікат, аналізуємо як звичайне.
 */

/** Коротший текст («Prenajmem 2-izbový byt, volať…») може збігтися в різних квартир. */
export const MIN_FINGERPRINT = 200;

/** Вільний текст без блоку «Parametre:» і контактів, малими літерами; діакритика — окремими знаками (NFKD). */
const bareText = (description: string): string =>
  description
    .replace(/^Parametre:\n(?:- .*\n?)*/, '')
    // nehnutelnosti ховає телефони/e-mail за заглушкою, bazos показує — прибираємо і те, і те
    .replace(/\[kontakt skrytý\]/g, ' ')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ')
    .replace(/(?:\+|00)?\d(?:[ \/().-]?\d){8,}/g, ' ')
    .normalize('NFKD')
    .toLowerCase();

/** Відбиток вільного тексту оголошення: лише літери й цифри, без контактів і без блоку «Parametre:». */
export const textFingerprint = (description: string): string => bareText(description).replace(/[^a-z0-9]+/g, '');

const words = (description: string): string[] =>
  bareText(description).replace(/&(?:[a-z]+|#\d+);/g, ' ').replace(/\p{M}/gu, '').match(/[a-z]+|\d+/g) ?? [];

/** Частка фраз (по 4 слова поспіль) коротшого тексту, яка має бути й у довшому. */
const MIN_OVERLAP = 0.95;
const PHRASE = 4;
const phrases = (w: string[]) => new Set(w.slice(PHRASE - 1).map((_, i) => w.slice(i, i + PHRASE).join(' ')));

/** Площа з блоку «Parametre:»; bazos такого блоку не має → null. */
const paramArea = (description: string): number | null => {
  const m = description.match(/^Parametre:\n(?:- .*\n)*?- [^:\n]*plocha: (\d+(?:[.,]\d+)?) m²/i);
  return m ? Number(m[1].replace(',', '.')) : null;
};

/**
 * Той самий текст на двох сайтах, коли один із них щось додає: bazos — таблицю параметрів на початку, агенція —
 * рядок із контактом. Усе, що є в коротшому, має бути й у довшому: жодного свого слова чи числа (інший поверх, площа —
 * вже інша квартира) і ≥ 95% тих самих фраз. Різна площа в параметрах — різні квартири навіть з однаковим текстом.
 */
export function sameTextAcrossSites(a: string, b: string): boolean {
  const [areaA, areaB] = [paramArea(a), paramArea(b)];
  if (areaA !== null && areaB !== null && Math.abs(areaA - areaB) > 1) return false;
  if (sameText(a, { raw_text: b })) return true;
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
  if (short.join('').length < MIN_FINGERPRINT) return false;
  const known = new Set(long);
  if (short.some((w) => !known.has(w))) return false;
  const own = phrases(short);
  const other = phrases(long);
  return [...own].filter((p) => other.has(p)).length >= own.size * MIN_OVERLAP;
}

/** Оголошення, вердикт якого вже відомий: рядок БД або запис про видалене (там замість тексту — готовий відбиток). */
export type KnownListing = Pick<ListingRow, 'source' | 'id' | 'url' | 'price' | 'status' | 'reject_reason' | 'text_result_json' | 'photo_result_json'> & {
  raw_text?: string | null;
  fingerprint?: string;
  removed?: boolean;
};

/** Чи той самий текст (відбиток) — і достатньо довгий, щоб збіг не був випадковим. */
export function sameText(a: string, known: Pick<KnownListing, 'raw_text' | 'fingerprint'>): boolean {
  const fp = textFingerprint(a);
  return fp.length >= MIN_FINGERPRINT && (known.fingerprint ?? textFingerprint(known.raw_text ?? '')) === fp;
}

/**
 * Повторна публікація на тому ж сайті під новим ID: старі оголошення з тією ж ціною й текстом (кандидати —
 * Db.repostCandidates). Повертає стару пару і її долю або null, якщо певності немає. Чи зникла стара сторінка,
 * перевіряє викликач: поки вона жива, це може бути інша квартира (197086438 підійшло, 197086439 — ні).
 * - кілька старих із різною долею — не ясно, котра з квартир повернулась → null;
 * - підійшла, але не надіслана (`matched`) → null: інакше про квартиру ніхто не дізнався б.
 */
export function findRepost(
  listing: Pick<Listing, 'price' | 'description'>,
  candidates: KnownListing[],
): { olds: KnownListing[]; outcome: 'matched' | 'rejected' } | null {
  if (listing.price === null) return null;
  const olds = candidates.filter((c) => c.price === listing.price && sameText(listing.description, c));
  const outcomes = new Set(olds.map((c) => (c.status === 'matched' ? null : twinOutcome(c))));
  const [outcome] = outcomes;
  return outcomes.size === 1 && outcome ? { olds, outcome } : null;
}

/**
 * Двійник оголошення серед кандидатів з інших джерел (та сама ціна, вже з вердиктом — відбирає Db.twinCandidates).
 * Двійників буває кілька (по одному на сайт): перевага тому, що підійшов, — користувач цю квартиру вже має; далі тому,
 * за яким вирішити не можна (відхилений за фото) — тоді аналізуємо самі. null — двійника немає або певності немає.
 */
export function findTwin(listing: Pick<Listing, 'source' | 'price' | 'description'>, candidates: ListingRow[]): ListingRow | null {
  if (listing.price === null) return null;
  const twins = candidates.filter(
    (c) => c.source !== listing.source && c.price === listing.price && c.raw_text && sameTextAcrossSites(listing.description, c.raw_text),
  );
  return twins.find((t) => twinOutcome(t) === 'matched') ?? twins.find((t) => twinOutcome(t) === null) ?? twins[0] ?? null;
}

/**
 * Що робити з дублікатом залежно від долі двійника:
 * - 'matched' — двійник підійшов (користувач його вже отримав або отримає) → беремо його оцінки, окремо не шлемо;
 * - 'rejected' — двійник відхилено за текстом → той самий текст дасть той самий вердикт;
 * - null — двійника відхилено за фото / без фото (на іншому сайті фото можуть бути інші) → аналізуємо як звичайне.
 */
export function twinOutcome(twin: KnownListing): 'matched' | 'rejected' | null {
  if ((twin.status === 'matched' || twin.status === 'notified') && twin.text_result_json && twin.photo_result_json) return 'matched';
  if (twin.status === 'rejected' && twin.text_result_json && twin.reject_reason?.startsWith('текст:')) return 'rejected';
  return null;
}

export const DUPLICATE_PREFIX = 'дублікат';
/** Позначка в reject_reason: «дублікат bazos:197391295». */
export const duplicateNote = (twin: Pick<ListingRow, 'source' | 'id'>) => `${DUPLICATE_PREFIX} ${twin.source}:${twin.id}`;
/** Ключ двійника `source:id` з позначки «дублікат …»; звичайне оголошення → undefined. */
export const duplicateOf = (row: Pick<ListingRow, 'reject_reason'>) => row.reject_reason?.match(/^дублікат ([\w-]+:[\w-]+)/)?.[1];
/** Чи це примітка про дублікат (сама або після «текст: »), а не звичайна причина відмови. */
export const isDuplicateNote = (reason: string | null | undefined) => !!reason && /^(?:текст: )?дублікат [\w-]+:[\w-]+/.test(reason);
