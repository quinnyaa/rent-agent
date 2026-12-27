import * as cheerio from 'cheerio';
import type { City } from '../cities.ts';
import { fetchPage, headPage, HttpError, RedirectError } from '../http.ts';
import { formatDate } from './nehnutelnosti.ts';
import type { Listing, ListingSummary, SourceAdapter } from './types.ts';

// Деталі розмітки — docs/source-zoznamrealit.md
const BASE = 'https://www.zoznamrealit.sk';
const SOURCE = 'zoznamrealit';
const MAX_PAGES = 20;

const clean = (s: string) => s.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

/** Сторінка пошуку, від 1. На сайті друга сторінка — `/reality/1/`; фільтр — zoznamrealitQuery у src/cities.ts. */
export function searchPageUrl(page: number, query: string): string {
  return `${BASE}/reality${page > 1 ? `/${page - 1}/` : ''}?ref=qs&q=${encodeURIComponent(query)}`;
}

export function parsePrice(text: string): number | null {
  const m = clean(text).match(/^(\d[\d ]*)(?:,\d+)?\s*€/);
  return m ? Number(m[1].replace(/ /g, '')) : null;
}

/** ID — число в кінці адреси оголошення (`/<slug>-992002`); null — це не сторінка оголошення. */
export function listingId(url: string): string | null {
  try {
    const { origin, pathname } = new URL(url, BASE);
    return origin === BASE ? (pathname.match(/^\/[^/]+-(\d+)$/)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Куди привів редирект зі сторінки оголошення `url`: 'gone' — на головну (так сайт відповідає, коли оголошення немає),
 * 'same' — те саме оголошення з іншим slug, 'other' — будь-що інше, про долю оголошення це нічого не каже.
 */
export function redirectTarget(url: string, to: string): 'gone' | 'same' | 'other' {
  const target = new URL(to, url);
  if (target.origin === BASE && target.pathname === '/' && !target.search) return 'gone';
  const id = listingId(target.href);
  return id !== null && id === listingId(url) ? 'same' : 'other';
}

export function parseSearchPage(html: string): { items: ListingSummary[]; hasNext: boolean } {
  const $ = cheerio.load(html);
  const items: ListingSummary[] = [];
  $('.top-seller-list__item').each((_, el) => {
    const card = $(el);
    const link = card.find('a.top-seller-list__item-headline').first();
    const href = link.attr('href') ?? '';
    const id = listingId(href);
    if (!id) return;
    const priceText = clean(card.find('.top-seller-list__item-price').first().text());
    items.push({
      source: SOURCE,
      id,
      url: new URL(href, BASE).href,
      title: clean(link.text()),
      price: parsePrice(priceText),
      priceText,
      location: clean(card.find('.top-seller-list__item-location').first().text()),
      date: null, // є лише на сторінці оголошення
      isTop: false,
      hasPhoto: (card.find('img.top-seller-list__item-image').attr('src') ?? '').includes(`/${id}_`),
    });
  });
  return { items, hasNext: $('link[rel="next"]').length > 0 };
}

export function parseDetailPage(html: string, summary: Pick<ListingSummary, 'id' | 'url'>): Listing {
  const $ = cheerio.load(html);
  const title = clean($('.detail__description h1').first().text());
  // Перший блок — опис продавця; другий такий самий — згенерований сайтом текст про вулицю, не про квартиру
  const textEl = $('.detail-content__text').first();
  if (!title || !textEl.length) throw new Error(`zoznamrealit ${summary.id}: дані оголошення не знайдено — змінилась розмітка?`);

  const priceText = clean($('.detail__info-price').first().text());

  const params = new Map<string, string>();
  const add = (label: string, value: string) => {
    // «nie» сайт ставить і тоді, коли продавець нічого не вказав — це не відповідь
    if (label && value && value !== 'nie' && !params.has(label)) params.set(label, value);
  };
  add('Typ', clean($('.detail__info-type').first().text()));
  add('Cena', [priceText, clean($('.detail__info-price-box small').first().text())].filter(Boolean).join(' '));
  $('.detail__property').each((_, el) => {
    const key = $(el).find('.detail__property-key').first();
    const label = clean(key.text()).replace(/[.:\s]+$/, '');
    key.remove();
    if (label !== 'Štát') add(label, clean($(el).text()));
  });
  $('.detail-detailed-information__table tr').each((_, tr) => add(clean($(tr).find('th').text()), clean($(tr).find('td').text())));

  textEl.find('br').replaceWith('\n');
  textEl.find('.zr-li').replaceWith('- ');
  textEl.find('p, h2, h3, h4, li, div').append('\n');
  const text = textEl
    .text()
    .split('\n')
    .map(clean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Файли фото починаються з ID оголошення — чужі (карусель «ďalšie byty») не потраплять
  const photoUrls = $('a[href^="/fotky/"]')
    .map((_, a) => $(a).attr('href'))
    .get()
    .filter((u) => u.includes(`/${summary.id}_`))
    .map((u) => new URL(u, BASE).href);

  return {
    source: SOURCE,
    id: summary.id,
    url: summary.url,
    title,
    price: parsePrice(priceText),
    priceText,
    location: [params.get('Mesto'), params.get('Ulica')].filter(Boolean).join(', '),
    date: formatDate(html.match(/"datePosted":\s*"(\d{4}-\d{2}-\d{2})/)?.[1]),
    description: `Parametre:\n${[...params].map(([k, v]) => `- ${k}: ${v}`).join('\n')}\n\n${text}`,
    photoUrls: [...new Set(photoUrls)],
  };
}

export const zoznamrealit: SourceAdapter = {
  name: SOURCE,

  supports: (city: City) => !!city.zoznamrealitQuery,

  async fetchSearch(city: City, warn: (msg: string) => void = console.warn) {
    const query = city.zoznamrealitQuery;
    if (!query) throw new Error(`zoznamrealit: для міста ${city.name} пошук не налаштовано`);
    const byId = new Map<string, ListingSummary>();
    for (let page = 1; ; page++) {
      const { text, url } = await fetchPage(searchPageUrl(page, query));
      // Незрозумілу адресу сайт перенаправляє на головну, а там оголошення з усієї країни
      if (!new URL(url).pathname.startsWith('/reality')) throw new Error(`zoznamrealit: пошук перенаправлено на ${url} — змінився формат адреси?`);
      const { items, hasNext } = parseSearchPage(text);
      for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
      if (!hasNext) break;
      // Загальної кількості сайт у пошуку не показує — про неповний обхід каже лише посилання на наступну сторінку
      if (items.length === 0 || page >= MAX_PAGES) {
        warn(`зібрано ${byId.size} оголошень, але є ще сторінки — пошук неповний`);
        break;
      }
    }
    return [...byId.values()];
  },

  parseLink({ hostname, pathname }) {
    const url = `${BASE}${pathname.replace(/\/$/, '')}`;
    const id = /^(www\.)?zoznamrealit\.sk$/.test(hostname) ? listingId(url) : null;
    return id ? { id, url } : null;
  },

  async fetchListing(summary) {
    const page = await fetchPage(summary.url);
    if (page.url !== summary.url) {
      const target = redirectTarget(summary.url, page.url);
      if (target === 'gone') throw new HttpError(410, summary.url);
      if (target === 'other') throw new RedirectError(summary.url, page.url);
    }
    return parseDetailPage(page.text, summary);
  },

  async isAlive(url) {
    try {
      const { status, location } = await headPage(url);
      if (status === 404 || status === 410) return false;
      if (status >= 300 && status < 400) return location ? { gone: false, same: true, other: null }[redirectTarget(url, location)] : null;
      return status >= 200 && status < 300 ? true : null;
    } catch {
      return null;
    }
  },
};
