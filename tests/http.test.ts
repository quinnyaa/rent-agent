import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertAllowedUrl, BlockedError, fetchBuffer, fetchPage } from '../src/http.ts';
import { intSetting } from '../src/env.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Паузи ввічливості (2–5 с між запитами) прокручуються фейковим годинником, щоб тест не чекав і не впирався в тайм-аут. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const guarded = promise.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  const result = await guarded;
  if ('error' in result) throw result.error;
  return result.value;
}

describe('assertAllowedUrl', () => {
  it('пропускає https на bazos.sk і піддоменах', () => {
    for (const url of ['https://reality.bazos.sk/inzerat/1/x.php', 'https://www.bazos.sk/img/1/001/1.jpg', 'https://bazos.sk/']) {
      expect(() => assertAllowedUrl(url)).not.toThrow();
    }
  });

  it('відкидає інші хости, http і сміття', () => {
    for (const url of [
      'http://reality.bazos.sk/inzerat/1/',
      'https://evil.example/img/123/1.jpg',
      'https://bazos.sk.evil.example/img/123/1.jpg',
      'https://evilbazos.sk/img/123/1.jpg',
      'https://127.0.0.1/img/123/1.jpg',
      'https://reality.bazos.sk:8443/inzerat/1/',
      'https://user:pass@reality.bazos.sk/inzerat/1/',
      'https://reality.bazos.sk@evil.example/inzerat/1/',
      'http://localhost:8080/inzerat/1/',
      'file:///etc/passwd',
      'не адреса',
    ]) {
      expect(() => assertAllowedUrl(url), url).toThrow(BlockedError);
    }
  });
});

describe('запити', () => {
  beforeEach(() => void vi.useFakeTimers());

  it('не йде за редиректом на чужий хост', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(settle(fetchPage('https://reality.bazos.sk/inzerat/1/x.php'))).rejects.toThrow(BlockedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('іде за редиректом у межах сайту і повертає кінцеву адресу', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('/inzerat/')
        ? new Response(null, { status: 301, headers: { location: '/inzeraty/byt/' } })
        : new Response('<html>пошук</html>'),
    );
    vi.stubGlobal('fetch', fetchMock);
    const page = await settle(fetchPage('https://reality.bazos.sk/inzerat/1/x.php'));
    expect(page).toEqual({ text: '<html>пошук</html>', url: 'https://reality.bazos.sk/inzeraty/byt/' });
  });

  it('обриває завелику відповідь', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(26 * 1024 * 1024))));
    await expect(settle(fetchBuffer('https://www.bazos.sk/img/1/001/1.jpg'))).rejects.toThrow(BlockedError);
  });
});

describe('черга: фото попереду сторінок', () => {
  it('фото обганяють сторінки, що ще чекають; усе строго по одному, паузи ті самі', async () => {
    vi.useFakeTimers();
    const starts: { url: string; at: number }[] = [];
    let parallel = 0, max = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      starts.push({ url: url.split('/').at(-1)!, at: Date.now() });
      max = Math.max(max, ++parallel);
      await new Promise((r) => setTimeout(r, 100));
      parallel--;
      return new Response('x');
    });
    const page = (n: number) => fetchPage(`https://reality.bazos.sk/inzerat/${n}/p${n}`);
    const photo = (n: number) => fetchBuffer(`https://www.bazos.sk/img/1/001/f${n}`);
    // Перша сторінка вже завантажується, коли з'являються фото
    const all = [page(1), page(2), page(3), photo(1), photo(2)];
    await settle(Promise.all<unknown>(all));
    expect(starts.map((s) => s.url)).toEqual(['p1', 'f1', 'f2', 'p2', 'p3']);
    expect(max).toBe(1);
    const gap = (i: number) => starts[i].at - starts[i - 1].at;
    expect(gap(1)).toBeGreaterThanOrEqual(500);
    expect(gap(3)).toBeGreaterThanOrEqual(2000); // перед сторінкою — повна пауза
    expect(gap(4)).toBeGreaterThanOrEqual(2000);
  });
});

describe('intSetting', () => {
  it('порожнє → типове, коректне → число', () => {
    expect(intSetting('X', undefined, 4, 1, 16)).toBe(4);
    expect(intSetting('X', '', 4, 1, 16)).toBe(4);
    expect(intSetting('X', '8', 4, 1, 16)).toBe(8);
  });

  it('сміття і значення поза межами → типове з попередженням', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const raw of ['abc', '0', '99', '2.5', '-1']) expect(intSetting('X', raw, 4, 1, 16)).toBe(4);
    expect(warn).toHaveBeenCalledTimes(5);
    warn.mockRestore();
  });
});
