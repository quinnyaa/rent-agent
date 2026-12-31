import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramNotifier } from '../src/telegram.ts';

// Файл лише читається й кладеться у форму — вміст не важливий
const PHOTO = fileURLToPath(import.meta.url);

const ok = () => Response.json({ ok: true });
const tooMany = (sec: number) => Response.json({ ok: false, description: 'Too Many Requests', parameters: { retry_after: sec } }, { status: 429 });

/** Фейковий Telegram: пам'ятає час, метод і максимум одночасних запитів; `reply` вирішує, що відповісти на n-й. */
function server(reply: (n: number) => Response | Error) {
  const calls: { at: number; method: string }[] = [];
  const state = { calls, parallel: 0, max: 0 };
  const t0 = Date.now();
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push({ at: Date.now() - t0, method: url.split('/').pop()! });
    state.max = Math.max(state.max, ++state.parallel);
    const r = reply(calls.length);
    await new Promise((done) => setTimeout(done, 1000));
    state.parallel--;
    if (r instanceof Error) throw r;
    return r;
  });
  return state;
}
const settled = async <T>(p: Promise<T>[]) => {
  const all = Promise.allSettled(p);
  await vi.runAllTimersAsync();
  return (await all).map((r) => r.status);
};

describe('TelegramNotifier: одна черга і спільна пауза (баг 4)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('одночасні альбоми й повідомлення йдуть строго по одному, у порядку викликів', async () => {
    const s = server(ok);
    const tg = new TelegramNotifier('t', 'c');
    expect(await settled([tg.sendListing('a', [PHOTO]), tg.sendMessage('b'), tg.sendListing('c', [PHOTO])])).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(s.max).toBe(1);
    expect(s.calls.map((c) => c.method)).toEqual(['sendMediaGroup', 'sendMessage', 'sendMediaGroup']);
  });

  it('429 зупиняє всю чергу на retry_after; багато 429 поспіль не з\'їдають спроби', async () => {
    const s = server((n) => (n <= 6 ? tooMany(5) : ok()));
    const tg = new TelegramNotifier('t', 'c');
    expect(await settled(Array.from({ length: 6 }, (_, i) => tg.sendListing(String(i), [PHOTO])))).toEqual(Array(6).fill('fulfilled'));
    expect(s.max).toBe(1);
    expect(s.calls).toHaveLength(12); // 6 відмов + 6 успішних
    for (let i = 1; i <= 6; i++) expect(s.calls[i].at - s.calls[i - 1].at).toBeGreaterThanOrEqual(6000);
  });

  it('завелика пауза — помилка без вічного очікування; черга після неї живе', async () => {
    const s = server((n) => (n === 1 ? tooMany(100_000) : ok()));
    const tg = new TelegramNotifier('t', 'c');
    expect(await settled([tg.sendMessage('a'), tg.sendMessage('b')])).toEqual(['rejected', 'rejected']);
    expect(s.calls).toHaveLength(1); // під час паузи Telegram не чіпаємо
    vi.setSystemTime(Date.now() + 100_010_000);
    expect(await settled([tg.sendMessage('c')])).toEqual(['fulfilled']);
  });

  it('мережева помилка — 3 спроби, наступне повідомлення все одно йде', async () => {
    const s = server((n) => (n <= 3 ? new Error('fetch failed') : ok()));
    const tg = new TelegramNotifier('t', 'c');
    expect(await settled([tg.sendMessage('a'), tg.sendMessage('b')])).toEqual(['rejected', 'fulfilled']);
    expect(s.calls).toHaveLength(4);
  });

  it('Telegram не зміг обробити фото — пробує ще раз одразу; інша відмова 400 — ні', async () => {
    const bad = (description: string) => Response.json({ ok: false, description }, { status: 400 });
    const s = server((n) => (n === 1 ? bad('Bad Request: failed to send message #1 with the error message "IMAGE_PROCESS_FAILED"') : n === 2 ? ok() : bad('Bad Request: chat not found')));
    const tg = new TelegramNotifier('t', 'c');
    expect(await settled([tg.sendListing('a', [PHOTO]), tg.sendMessage('b')])).toEqual(['fulfilled', 'rejected']);
    expect(s.calls).toHaveLength(3);
  });
});
