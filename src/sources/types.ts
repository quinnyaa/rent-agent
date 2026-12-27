import type { City } from '../cities.ts';

/** Картка зі сторінки пошуку (дешево, без відкриття оголошення). */
export interface ListingSummary {
  source: string;
  id: string;
  url: string;
  title: string;
  price: number | null;
  priceText: string;
  location: string;
  date: string | null;
  isTop: boolean;
  /** Чи є мініатюра на картці пошуку. Не задано — джерело цього не повідомляє. */
  hasPhoto?: boolean;
}

/** Повне оголошення — однаковий формат для всіх джерел. */
export interface Listing {
  source: string;
  id: string;
  url: string;
  title: string;
  price: number | null;
  priceText: string;
  location: string;
  date: string | null;
  description: string;
  photoUrls: string[];
}

export interface SourceAdapter {
  name: string;
  /** Чи налаштовано це джерело для міста. Якщо методу немає — джерело працює для всіх міст. */
  supports?(city: City): boolean;
  /**
   * Обходить усі сторінки пошуку для міста, повертає унікальні картки в порядку сайту.
   * Якщо зібрано помітно менше, ніж заявляє сайт, — `warn` із поясненням (іде в підсумок і runs.error).
   */
  fetchSearch(city: City, warn?: (msg: string) => void): Promise<ListingSummary[]>;
  /**
   * Посилання на оголошення цього сайту (з чату) → ID і канонічна адреса без query; null — інший сайт або не оголошення.
   */
  parseLink(url: URL): { id: string; url: string } | null;
  /** Кидає HttpError 404/410, якщо оголошення видалене. */
  fetchListing(summary: ListingSummary): Promise<Listing>;
  /** Чи сторінка оголошення ще відкривається. null — не вдалося перевірити (мережа/5xx). */
  isAlive(url: string): Promise<boolean | null>;
}

/**
 * Пояснення, якщо пошук зібрано не повністю; null — усе гаразд. До 10% різниці — звичайний зсув оголошень між
 * сторінками під час обходу; `truncated` — обхід зупинив ліміт сторінок, тоді попереджаємо за будь-якої різниці.
 */
export function incompleteSearch(collected: number, total: number | null, truncated = false): string | null {
  if (total === null || (truncated ? collected >= total : collected >= total * 0.9)) return null;
  return `зібрано ${collected} з ${total} оголошень${truncated ? ' — досягнуто ліміту сторінок' : ' — пошук неповний'}`;
}
