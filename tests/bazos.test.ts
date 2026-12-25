import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CITIES } from '../src/cities.ts';
import { Db } from '../src/db.ts';
import { bazos, parseDetailPage, parsePrice, parseSearchPage, redirectTarget, searchPageUrl } from '../src/sources/bazos.ts';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf-8');

describe('bazos: сторінка пошуку', () => {
  const p1 = parseSearchPage(fixture('bazos-search-p1.html'));

  it('знаходить 20 карток і загальну кількість', () => {
    expect(p1.items).toHaveLength(20);
    expect(p1.total).toBe(152);
  });

  it('не плутає шапку таблиці з карткою', () => {
    expect(p1.items.every((i) => /^\d+$/.test(i.id))).toBe(true);
  });

  it('парсить поля картки', () => {
    expect(p1.items[0]).toEqual({
      source: 'bazos',
      id: '196497972',
      url: 'https://reality.bazos.sk/inzerat/196497972/kompletne-zariadeny-2-izbovy-byt-v-novostavbe-jedlicka.php',
      title: 'Kompletne zariadený 2 izbový byt v novostavbe Jedlička',
      price: 550,
      priceText: '550 €',
      location: 'Poprad 058 01',
      date: '3.11. 2026',
      isTop: true,
      hasPhoto: true,
    });
  });

  it('hasPhoto — чи є мініатюра на картці', () => {
    const noThumb = fixture('bazos-search-p1.html').replace(/<img[^>]*class="obrazek"[^>]*>/, '');
    expect(parseSearchPage(noThumb).items.map((i) => i.hasPhoto)).toEqual([false, ...Array(19).fill(true)]);
    // Справжня картка без фото (198759606, 2026-12-23): img.obrazek є, але це заглушка
    const empty = fixture('bazos-search-p1.html').replace(/<img src="[^"]*"( class="obrazek")/, '<img src="https://www.bazos.sk/obrazky/empty.gif"$1');
    expect(parseSearchPage(empty).items.map((i) => i.hasPhoto)).toEqual([false, ...Array(19).fill(true)]);
  });

  it('розпізнає TOP-оголошення', () => {
    expect(p1.items.filter((i) => i.isTop)).toHaveLength(7);
  });

  it('перша (20) і остання неповна (12) сторінки дають 32 унікальні ID', () => {
    const ids = new Set<string>();
    let count = 0;
    for (const p of [1, 8]) {
      const { items } = parseSearchPage(fixture(`bazos-search-p${p}.html`));
      count += items.length;
      items.forEach((i) => ids.add(i.id));
    }
    expect(count).toBe(32);
    expect(ids.size).toBe(32);
  });

  it('загальна кількість із пробілами й nbsp; сусіднє число не приклеюється', () => {
    const total = (t: string) => parseSearchPage(`<div class="listainzerat"><div class="inzeratynadpis">Zobrazených 1-20 inzerátov ${t}</div></div>`).total;
    expect(total('z 152')).toBe(152);
    expect(total('z 1 234')).toBe(1234);
    expect(total('z 1&nbsp;234')).toBe(1234);
    expect(total('z 12\u202f345 Cena')).toBe(12345);
    expect(total('z 152 20')).toBe(152);
  });

  it('формує URL пагінації', () => {
    expect(searchPageUrl(0)).toMatch(/^https:\/\/reality\.bazos\.sk\/prenajmu\/byt\/\?hledat=&hlokalita=05801&humkreis=5&cenaod=&cenado=\d+&order=$/);
    expect(searchPageUrl(40)).toContain('/prenajmu/byt/40/?');
  });
});

describe('bazos: сторінка оголошення', () => {
  it('витягує всі поля і всі фото в повному розмірі', () => {
    const l = parseDetailPage(fixture('bazos-detail-196497972.html'), {
      id: '196497972',
      url: 'https://reality.bazos.sk/inzerat/196497972/x.php',
    });
    expect(l.title).toBe('Kompletne zariadený 2 izbový byt v novostavbe Jedlička');
    expect(l.price).toBe(550);
    expect(l.location).toBe('058 01 Poprad');
    expect(l.date).toBe('3.11. 2026');
    expect(l.description).toMatch(/^Hľadáte príjemný/);
    expect(l.description).toContain('Depozit: 2-mesačný');
    expect(l.description).toContain('\n');
    expect(l.description).not.toContain('<br');
    expect(l.photoUrls).toHaveLength(13);
    expect(l.photoUrls[0]).toBe('https://www.bazos.sk/img/1/972/196497972.jpg?t=1792597100');
    expect(l.photoUrls.every((u) => !u.includes('/1t/'))).toBe(true);
  });

  it('бере дату з шапки, а не з блоку схожих оголошень', () => {
    const l = parseDetailPage(fixture('bazos-detail-197124498.html'), { id: '197124498', url: 'u' });
    expect(l.date).toBe('2.11. 2026');
    expect(l.photoUrls).toHaveLength(6);
    expect(l.description).toContain('Je nezariadený.');
    expect(l.description).not.toContain('&nbsp;');
  });

  it('гарсоньєра з 3 фото', () => {
    const l = parseDetailPage(fixture('bazos-detail-197111926.html'), { id: '197111926', url: 'u' });
    expect(l.title).toBe('Na PRENÁJOM garsónka, ul. Pavlovova, Poprad');
    expect(l.price).toBe(400);
    expect(l.photoUrls).toHaveLength(3);
  });

  it('падає з зрозумілою помилкою, якщо розмітка інша', () => {
    expect(() => parseDetailPage('<html></html>', { id: '1', url: 'u' })).toThrow(/заголовок/);
  });
});

describe('parsePrice', () => {
  it.each([
    ['550 €', 550],
    ['   1 200 €', 1200],
    ['Dohodou', null],
    ['V texte', null],
  ])('%s → %s', (text, expected) => expect(parsePrice(text)).toBe(expected));
});

describe('redirectTarget', () => {
  const url = 'https://reality.bazos.sk/inzerat/196186050/3-izbovy-byt.php';
  it('те саме оголошення', () => expect(redirectTarget(url, '/inzerat/196186050/novy.php')).toBe('same'));
  // Справжня відповідь на видалене 198619770 (2026-12-23)
  it('видалене', () => expect(redirectTarget(url, 'https://reality.bazos.sk/inzeraty/atraktivny-2/')).toBe('gone'));
  it('інше', () => expect(redirectTarget(url, 'https://reality.bazos.sk/')).toBe('other'));
});

/** Підміняє fetch: адреса → відповідь; таймери фейкові, щоб не чекати ввічливі паузи http.ts. */
function mockFetch(routes: Record<string, () => Response>) {
  vi.useFakeTimers();
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const route = routes[url];
    if (!route) throw new Error(`неочікуваний запит: ${url}`);
    return route();
  });
  return calls;
}
async function settle<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  await vi.runAllTimersAsync();
  return promise;
}

describe('bazos: isAlive (звірка і топ)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const url = 'https://reality.bazos.sk/inzerat/196497972/2-izbovy-byt.php';
  const status = (code: number, location?: string) => () =>
    new Response(null, { status: code, headers: location ? { location } : {} });
  const alive = async (route: () => Response) => {
    vi.unstubAllGlobals();
    const calls = mockFetch({ [url]: route });
    const r = await settle(bazos.isAlive(url));
    expect(calls).toEqual([`HEAD ${url}`]); // лише HEAD, без переходу за редиректом
    return r;
  };

  it('200 → живе; 404/410 → видалене', async () => {
    expect(await alive(status(200))).toBe(true);
    expect(await alive(status(404))).toBe(false);
    expect(await alive(status(410))).toBe(false);
  });

  it('301 на /inzeraty/… → видалене; 301 на інше оголошення-сторінку → живе; 301 без Location → невідомо', async () => {
    expect(await alive(status(301, '/inzeraty/2-izbovy-byt/'))).toBe(false);
    expect(await alive(status(301, '/inzerat/196497972/2-izbovy-byt-novy.php'))).toBe(true);
    expect(await alive(status(301))).toBeNull();
  });

  it('будь-який інший редирект (блокування, технічні роботи) → невідомо, не видаляємо', async () => {
    for (const to of [
      '/', '/prenajmu/byt/', '/udrzba.php', 'https://www.bazos.sk/', 'https://www.bazos.sk/inzeraty/x/', 'https://evil.example/inzeraty/x/',
      '/inzerat/111/ine.php', '/x?u=/inzeraty/y/',
    ]) {
      expect(await alive(status(301, to)), to).toBeNull();
    }
  });

  it('5xx, 429 і мережева помилка → невідомо (null), запис лишається', async () => {
    expect(await alive(status(503))).toBeNull();
    expect(await alive(status(429))).toBeNull();
    vi.unstubAllGlobals();
    mockFetch({});
    expect(await settle(bazos.isAlive(url))).toBeNull();
  });
});

describe('bazos: fetchListing і редиректи', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const url = 'https://reality.bazos.sk/inzerat/196497972/2-izbovy-byt.php';
  const summary = { ...parseSearchPage(fixture('bazos-search-p1.html')).items[0], url };
  /** Помилка fetchListing, коли сторінка редиректить на `to`, а та відповідає `target`. */
  const failure = async (to: string, target: () => Response): Promise<unknown> => {
    vi.unstubAllGlobals();
    mockFetch({ [url]: () => new Response(null, { status: 301, headers: { location: to } }), [to]: target });
    return settle(bazos.fetchListing(summary).then(() => 'ok', (err: unknown) => err));
  };

  it('редирект на /inzeraty/… → 410 (видалене), навіть якщо та сторінка віддає 404', async () => {
    const to = 'https://reality.bazos.sk/inzeraty/atraktivny-2/';
    expect(await failure(to, () => new Response('<html></html>'))).toMatchObject({ status: 410 });
    expect(await failure(to, () => new Response(null, { status: 404 }))).toMatchObject({ status: 410 });
  });

  it('інший редирект → звичайна помилка без 404/410, навіть якщо кінцева сторінка віддає 404', async () => {
    const to = 'https://www.bazos.sk/udrzba.php';
    for (const target of [() => new Response('<html></html>'), () => new Response(null, { status: 404 })]) {
      const err = await failure(to, target);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toHaveProperty('status');
    }
  });

  it('404 самої сторінки → видалене; той самий ID з новим slug → звичайна сторінка', async () => {
    mockFetch({ [url]: () => new Response(null, { status: 404 }) });
    await expect(settle(bazos.fetchListing(summary))).rejects.toMatchObject({ status: 404 });
    expect(await failure('https://reality.bazos.sk/inzerat/196497972/novy.php', () => new Response(fixture('bazos-detail-196497972.html')))).toBe('ok');
  });
});

describe('bazos: обхід усіх сторінок пошуку і last_seen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('проходить 8 сторінок (152 оголошення), і звірка не бачить «поза пошуком» жодного з них', async () => {
    const p1 = fixture('bazos-search-p1.html');
    const query = CITIES.poprad.bazosQuery;
    // Сторінки 1–7: картки першої сторінки з унікальними ID (префікс — номер сторінки), сторінка 8 — справжня остання (12)
    const page = (n: number) => () => new Response(p1.replace(/\/inzerat\/(\d+)\//g, (_m, id) => `/inzerat/${n}${id}/`));
    const routes: Record<string, () => Response> = { [searchPageUrl(140, query)]: () => new Response(fixture('bazos-search-p8.html')) };
    for (let n = 0; n < 7; n++) routes[searchPageUrl(n * 20, query)] = page(n + 1);
    const calls = mockFetch(routes);
    const items = await settle(bazos.fetchSearch(CITIES.poprad));
    expect(calls).toHaveLength(8);
    expect(items).toHaveLength(152);
    expect(new Set(items.map((i) => i.id)).size).toBe(152);
    vi.useRealTimers();

    // Як Runner.collect: усі вже є в БД (+2 зниклі), прогін торкається кожної картки з пошуку
    const db = new Db(':memory:');
    for (const s of items) db.insertSummary(s, 'rejected');
    for (const id of ['gone1', 'gone2']) db.insertSummary({ ...items[0], id }, 'notified');
    await new Promise((r) => setTimeout(r, 5));
    const startedAt = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    for (const s of items) db.touch(s, db.get(s.source, s.id)!);
    expect(db.notSeenSince(startedAt).map((r) => r.id).sort()).toEqual(['gone1', 'gone2']);
  });

  /** Обхід, де заявлено `total`, а картки є лише на перших `full` сторінках. */
  const crawl = async (total: string, full: number, extra: (n: number) => string | null = () => null) => {
    const p1 = fixture('bazos-search-p1.html').replaceAll('z 152', `z ${total}`);
    vi.useFakeTimers();
    let requests = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      const n = Number(url.match(/byt\/(\d+)\//)?.[1] ?? 0) / 20;
      requests++;
      return new Response(extra(n) ?? (n < full ? p1.replace(/\/inzerat\/(\d+)\//g, (_m, id) => `/inzerat/${n + 1}${id}/`) : '<html></html>'));
    });
    const warnings: string[] = [];
    const items = await settle(bazos.fetchSearch(CITIES.poprad, (m) => warnings.push(m)));
    return { items: items.length, warnings, requests };
  };

  it('порожня сторінка раніше total → віддає знайдене і попереджає', async () => {
    const r = await crawl('152', 2);
    expect(r.items).toBe(40);
    expect(r.warnings).toEqual([expect.stringContaining('зібрано 40 з 152')]);
  });
  it('невеликий зсув між сторінками (≥ 90%) — без попередження', async () => {
    expect(await crawl('150', 7)).toMatchObject({ items: 140, warnings: [] });
  });
  it('упирається в MAX_PAGES → попереджає, навіть якщо зібрано понад 90%', async () => {
    const r = await crawl('1 234', 99);
    expect(r).toMatchObject({ items: 600, requests: 30 });
    expect(r.warnings).toEqual([expect.stringContaining('зібрано 600 з 1234')]);
    vi.unstubAllGlobals();
    expect((await crawl('620', 99)).warnings).toEqual([expect.stringContaining('зібрано 600 з 620')]);
  });
});
