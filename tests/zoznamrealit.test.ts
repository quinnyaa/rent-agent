import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CITIES } from '../src/cities.ts';
import { assertAllowedUrl, BlockedError, HttpError, RedirectError } from '../src/http.ts';
import { sourcesFor } from '../src/sources/index.ts';
import type { ListingSummary } from '../src/sources/types.ts';
import { listingId, parseDetailPage, parsePrice, parseSearchPage, redirectTarget, searchPageUrl, zoznamrealit } from '../src/sources/zoznamrealit.ts';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/zoznamrealit-${name}.html`, import.meta.url), 'utf-8');
const detail = (id: string) => parseDetailPage(fixture(`detail-${id}`), { id, url: `https://www.zoznamrealit.sk/x-${id}` });
const URL_992002 = 'https://www.zoznamrealit.sk/byt-992002';
const summary: ListingSummary = {
  source: 'zoznamrealit', id: '992002', url: URL_992002, title: 't', price: null, priceText: '', location: '', date: null, isTop: false,
};

/** Підміняє fetch: адреса → відповідь; таймери фейкові, щоб не чекати ввічливі паузи http.ts. */
function mockFetch(routes: Record<string, () => Response>) {
  vi.useFakeTimers();
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url);
    if (!routes[url]) throw new Error(`неочікуваний запит: ${url}`);
    return routes[url]();
  });
  return calls;
}
async function settle<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  await vi.runAllTimersAsync();
  return promise;
}
const html = (body: string) => new Response(body, { status: 200 });
const redirect = (location: string) => new Response(null, { status: 301, headers: { location } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('пошук', () => {
  it('картки', () => {
    const { items, hasNext } = parseSearchPage(fixture('search-last'));
    expect(hasNext).toBe(false);
    expect(items).toHaveLength(26);
    expect(new Set(items.map((i) => i.id)).size).toBe(26);
    expect(items[0]).toEqual({
      source: 'zoznamrealit',
      id: '1069879',
      url: 'https://www.zoznamrealit.sk/zrekonstruovany-2-izbovy-byt-v-poprade-na-prenajom-1069879',
      title: 'Zrekonštruovaný 2-izbový byt v Poprade na prenájom',
      price: 640,
      priceText: '640 €',
      location: 'Poprad / Dostojevského ulica',
      date: null,
      isTop: false,
      hasPhoto: true,
    });
    expect(items.find((i) => i.id === '1096973')).toMatchObject({ price: null, priceText: 'Cena v RK' });
  });

  it('є наступна сторінка', () => {
    const { items, hasNext } = parseSearchPage(fixture('search-p1'));
    expect(items).toHaveLength(30);
    expect(hasNext).toBe(true);
  });

  it('ціна', () => {
    expect(parsePrice('1 250 €')).toBe(1250);
    expect(parsePrice('440 €/mes.')).toBe(440);
    expect(parsePrice('Cena v RK')).toBeNull();
  });

  const city = { key: 't', name: 'Test', bazosQuery: '', zoznamrealitQuery: 'okres-poprad|cenado-800' };
  const p1 = 'https://www.zoznamrealit.sk/reality?ref=qs&q=okres-poprad%7Ccenado-800';
  const p2 = 'https://www.zoznamrealit.sk/reality/1/?ref=qs&q=okres-poprad%7Ccenado-800';

  it('обходить сторінки, доки є наступна, без повторів', async () => {
    expect([searchPageUrl(1, city.zoznamrealitQuery), searchPageUrl(2, city.zoznamrealitQuery)]).toEqual([p1, p2]);
    const calls = mockFetch({ [p1]: () => html(fixture('search-p1')), [p2]: () => html(fixture('search-last')) });
    const warn = vi.fn();
    const items = await settle(zoznamrealit.fetchSearch(city, warn));
    expect(calls).toEqual([p1, p2]);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    expect(items.length).toBeGreaterThan(30);
    expect(warn).not.toHaveBeenCalled();
  });

  it('порожня сторінка, хоча є наступна → попередження', async () => {
    mockFetch({ [p1]: () => html(fixture('search-p1')), [p2]: () => html('<head><link rel="next" href="/x"></head>') });
    const warn = vi.fn();
    expect(await settle(zoznamrealit.fetchSearch(city, warn))).toHaveLength(30);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('неповний'));
  });

  it('редирект на головну (там оголошення з усієї країни) → помилка, а не картки', async () => {
    mockFetch({ [p1]: () => redirect('https://www.zoznamrealit.sk/'), 'https://www.zoznamrealit.sk/': () => html(fixture('search-p1')) });
    await expect(settle(zoznamrealit.fetchSearch(city))).rejects.toThrow(/перенаправлено/);
  });
});

describe('оголошення', () => {
  it('поля, параметри й текст продавця', () => {
    const l = detail('992002');
    expect(l).toMatchObject({
      title: 'Na prenájom lukratívne 2-izbové byty v centre Popradu',
      price: 550,
      priceText: '550 €',
      location: 'Poprad, Francisciho',
      date: '22.4. 2026',
    });
    expect(l.description).toMatch(/^Parametre:\n- Typ: prenájom - 2-izbový byt\n- Cena: 550 € \+energie\n/);
    expect(l.description).toContain('- Zariadenie: zariadený');
    expect(l.description).not.toContain('Lódžia'); // «nie» — типове значення, а не відповідь
    expect(l.description).toContain('\n- 1. poschodie\n');
    expect(l.description).not.toContain('občianska vybavenosť na ulici'); // текст сайту про вулицю
    expect(l.photoUrls).toHaveLength(13);
    for (const u of l.photoUrls) {
      expect(u).toContain('/992002_');
      expect(() => assertAllowedUrl(u)).not.toThrow();
    }
  });

  it('ціна в тому самому вигляді, що й на картці — інакше кожен прогін бачив би зміну ціни', () => {
    const card = parseSearchPage(fixture('search-last')).items.find((i) => i.id === '1098173')!;
    expect(detail('1098173').priceText).toBe(card.priceText);
  });

  it('чужа розмітка → помилка', () => {
    expect(() => parseDetailPage('<h1>x</h1>', summary)).toThrow(/розмітка/);
  });
});

describe('видалені оголошення', () => {
  it('адреси й редиректи', () => {
    expect(listingId(URL_992002)).toBe('992002');
    expect(listingId('https://www.zoznamrealit.sk/prenajom/byty/poprad')).toBeNull();
    expect(listingId('https://example.com/byt-992002')).toBeNull();
    expect(redirectTarget(URL_992002, '/')).toBe('gone');
    expect(redirectTarget(URL_992002, '/iny-slug-992002')).toBe('same');
    expect(redirectTarget(URL_992002, '/udrzba')).toBe('other');
    expect(redirectTarget(URL_992002, 'https://example.com/')).toBe('other');
  });

  it('fetchListing: головна → 410, інший slug → оголошення, інше → RedirectError', async () => {
    const home = 'https://www.zoznamrealit.sk/';
    mockFetch({ [URL_992002]: () => redirect(home), [home]: () => html('') });
    await expect(settle(zoznamrealit.fetchListing(summary))).rejects.toMatchObject({ status: 410 } satisfies Partial<HttpError>);
    mockFetch({ [URL_992002]: () => redirect('/iny-992002'), [`${home}iny-992002`]: () => html(fixture('detail-992002')) });
    expect((await settle(zoznamrealit.fetchListing(summary))).price).toBe(550);
    mockFetch({ [URL_992002]: () => redirect('/udrzba'), [`${home}udrzba`]: () => html('') });
    await expect(settle(zoznamrealit.fetchListing(summary))).rejects.toThrow(RedirectError);
  });

  it('isAlive', async () => {
    const check = (res: () => Response) => {
      mockFetch({ [URL_992002]: res });
      return settle(zoznamrealit.isAlive(URL_992002));
    };
    expect(await check(() => html(''))).toBe(true);
    expect(await check(() => redirect('https://www.zoznamrealit.sk/'))).toBe(false);
    expect(await check(() => redirect('/iny-992002'))).toBe(true);
    expect(await check(() => redirect('/udrzba'))).toBeNull();
    expect(await check(() => new Response(null, { status: 503 }))).toBeNull();
  });
});

it('джерело працює лише для міст із zoznamrealitQuery; дозволено лише www', () => {
  expect(sourcesFor(CITIES.poprad).map((s) => s.name)).toEqual(['bazos', 'nehnutelnosti', 'zoznamrealit']);
  expect(sourcesFor(CITIES.kosice).map((s) => s.name)).toEqual(['bazos']);
  expect(() => assertAllowedUrl('https://rss.zoznamrealit.sk/x')).toThrow(BlockedError);
});
