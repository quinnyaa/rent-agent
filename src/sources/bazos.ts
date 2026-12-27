import * as cheerio from 'cheerio';
import { fetchPage, fetchText, headPage, HttpError, RedirectError } from '../http.ts';
import { DEFAULT_CITY, type City } from '../cities.ts';
import { incompleteSearch, type Listing, type ListingSummary, type SourceAdapter } from './types.ts';

// Деталі розмітки — docs/source-bazos.md
const BASE = 'https://reality.bazos.sk';
const SEARCH_PATH = '/prenajmu/byt/';
// Фільтр пошуку (локація, радіус, ціна) — bazosQuery у src/cities.ts
const PAGE_SIZE = 20;
const MAX_PAGES = 30;

export function searchPageUrl(offset: number, query: string = DEFAULT_CITY.bazosQuery): string {
  return `${BASE}${SEARCH_PATH}${offset ? `${offset}/` : ''}${query}`;
}

const clean = (s: string) => s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

export function parsePrice(text: string): number | null {
  const m = clean(text).match(/^([\d ]+)\s*€/);
  return m ? Number(m[1].replace(/ /g, '')) : null;
}

const parseDate = (text: string) => text.match(/\[(\d{1,2}\.\d{1,2}\. ?\d{4})\]/)?.[1] ?? null;

const listingId = (url: string) => new URL(url, BASE).pathname.match(/^\/inzerat\/(\d+)\//)?.[1] ?? null;

/**
 * Куди привів редирект зі сторінки оголошення `url`:
 * - 'gone' — reality.bazos.sk/inzeraty/<slug>/: так bazos відповідає на видалене оголошення (docs/source-bazos.md);
 * - 'same' — те саме оголошення (той самий ID, інший slug);
 * - 'other' — будь-що інше (блокування, технічні роботи): про долю оголошення це нічого не каже.
 */
export function redirectTarget(url: string, to: string): 'gone' | 'same' | 'other' {
  const target = new URL(to, url);
  if (target.origin !== BASE) return 'other';
  if (target.pathname.startsWith('/inzeraty/')) return 'gone';
  const id = listingId(target.href);
  return id !== null && id === listingId(url) ? 'same' : 'other';
}

export function parseSearchPage(html: string): { items: ListingSummary[]; total: number | null } {
  const $ = cheerio.load(html);
  // «z 152», «z 1 234» (clean перетворює nbsp на пробіл) — пробіл лише між групами по три цифри
  const totalMatch = clean($('div.listainzerat .inzeratynadpis').text()).match(/z (\d{1,3}(?: \d{3})+(?!\d)|\d+)/);
  const items: ListingSummary[] = [];

  // div.listainzerat (шапка таблиці) теж має inzeratyflex, але не має класу inzeraty
  $('div.inzeraty').each((_, el) => {
    const card = $(el);
    const link = card.find('h2.nadpis a').first();
    const href = link.attr('href') ?? '';
    const id = href.match(/\/inzerat\/(\d+)\//)?.[1];
    if (!id) return;
    const priceText = clean(card.find('.inzeratycena').text());
    items.push({
      source: 'bazos',
      id,
      url: new URL(href, BASE).href,
      title: clean(link.text()),
      price: parsePrice(priceText),
      priceText,
      location: clean(card.find('.inzeratylok').html()?.replace(/<br\s*\/?>/gi, ' ') ?? ''),
      date: parseDate(card.find('.velikost10').text()),
      isTop: card.find('.ztop').length > 0,
      // Без фото картка теж має img.obrazek, але із заглушкою /obrazky/empty.gif
      hasPhoto: /\/img\//.test(card.find('img.obrazek').attr('src') ?? ''),
    });
  });

  return { items, total: totalMatch ? Number(totalMatch[1].replace(/ /g, '')) : null };
}

export function parseDetailPage(html: string, summary: Pick<ListingSummary, 'id' | 'url'>): Listing {
  const $ = cheerio.load(html);
  const header = $('div.inzeratydetnadpis');
  const title = clean(header.find('h1').text());
  if (!title) throw new Error(`bazos ${summary.id}: заголовок не знайдено — змінилась розмітка?`);

  const descEl = $('div.popisdetail').first();
  descEl.find('br').replaceWith('\n');
  const description = descEl
    .text()
    .replace(/ /g, ' ')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Таблиця з полями «Meno:», «Lokalita:», «Cena:» …
  const field = (label: string) => {
    const row = $('td.listadvlevo tr').filter((_, tr) => clean($(tr).children('td').first().text()) === label);
    return row.children('td').slice(1);
  };
  const priceText = clean(field('Cena:').text());
  const location = field('Lokalita:')
    .find('a')
    .map((_, a) => clean($(a).text()))
    .get()
    .join(' ');

  const photoUrls = $('div.carousel img.carousel-cell-image')
    .map((_, img) => $(img).attr('data-flickity-lazyload') ?? $(img).attr('src'))
    .get()
    .filter((u): u is string => !!u && /\/img\/\d+\//.test(u));

  return {
    source: 'bazos',
    id: summary.id,
    url: summary.url,
    title,
    price: parsePrice(priceText),
    priceText,
    location,
    date: parseDate(header.find('.velikost10').text()),
    description,
    photoUrls: [...new Set(photoUrls)],
  };
}

/** Видалене (301 на /inzeraty/<slug>/) → HttpError 410; незрозумілий редирект → RedirectError. */
function checkRedirect(url: string, finalUrl: string) {
  const target = redirectTarget(url, finalUrl);
  if (target === 'gone') throw new HttpError(410, url);
  if (target === 'other') throw new RedirectError(url, finalUrl);
}

export const bazos: SourceAdapter = {
  name: 'bazos',

  async fetchSearch(city: City, warn: (msg: string) => void = console.warn) {
    const byId = new Map<string, ListingSummary>();
    let total: number | null = null;
    let truncated = true;
    for (let page = 0; page < MAX_PAGES; page++) {
      const offset = page * PAGE_SIZE;
      if (total !== null && offset >= total) {
        truncated = false;
        break;
      }
      const parsed = parseSearchPage(await fetchText(searchPageUrl(offset, city.bazosQuery)));
      total ??= parsed.total;
      if (parsed.items.length === 0) {
        truncated = false;
        break;
      }
      // Дедуп: порядок може зсуватись між запитами, TOP теж можуть повторюватись
      for (const item of parsed.items) if (!byId.has(item.id)) byId.set(item.id, item);
      if (total === null) throw new Error('bazos: не знайдено загальну кількість оголошень — змінилась розмітка?');
    }
    // Рівно MAX_PAGES сторінок теж можуть бути повним обходом
    const problem = incompleteSearch(byId.size, total, truncated && total !== null && total > MAX_PAGES * PAGE_SIZE);
    if (problem) warn(problem);
    return [...byId.values()];
  },

  parseLink({ hostname, pathname }) {
    const url = `${BASE}${pathname}`;
    const id = hostname === 'reality.bazos.sk' ? listingId(url) : null;
    return id ? { id, url } : null;
  },

  async fetchListing(summary) {
    const { url } = summary;
    let page;
    try {
      page = await fetchPage(url);
    } catch (err) {
      // Помилка — вже після редиректу: 404 чужої сторінки не означає, що оголошення видалене
      if (err instanceof HttpError && err.finalUrl !== url) checkRedirect(url, err.finalUrl);
      throw err;
    }
    checkRedirect(url, page.url);
    return parseDetailPage(page.text, summary);
  },

  async isAlive(url) {
    try {
      const { status, location } = await headPage(url);
      if (status === 404 || status === 410) return false;
      // Видалене — лише редирект на /inzeraty/…; без адреси чи будь-куди ще — невідомо (null), не видаляємо
      if (status >= 300 && status < 400) return location ? { gone: false, same: true, other: null }[redirectTarget(url, location)] : null;
      return status >= 200 && status < 300 ? true : null;
    } catch {
      return null;
    }
  },
};
