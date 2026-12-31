import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoResult, TextResult } from '../src/analyze/schemas.ts';
import { CITIES } from '../src/cities.ts';
import { Db } from '../src/db.ts';
import { photoDir } from '../src/photos.ts';
import { Runner, type RunnerOptions } from '../src/runner.ts';
import type { Listing, ListingSummary, SourceAdapter } from '../src/sources/types.ts';
import { syncDue, syncKey } from '../src/sync.ts';
import { looksSameFlat, type Notifier } from '../src/telegram.ts';

// Runner без мережі й Claude: аналіз і завантаження фото підмінені, решта (БД, черга, підсумок) — справжня
const analyzed = vi.hoisted(() => ({ text: [] as { id: string; priceText: string }[], verdict: 'yes' as 'yes' | 'no', score: 8, extracted: {} as Record<string, unknown> }));
vi.mock('../src/analyze/index.ts', async (orig) => ({
  ...(await orig<typeof import('../src/analyze/index.ts')>()),
  analyzeText: vi.fn(async (l: Listing): Promise<TextResult> => {
    analyzed.text.push({ id: l.id, priceText: l.priceText });
    return { ...textResult, verdict: analyzed.verdict, score: analyzed.score, extracted: analyzed.extracted };
  }),
  analyzePhotos: vi.fn(async (): Promise<PhotoResult> => photoResult),
}));
vi.mock('../src/photos.ts', async (orig) => ({
  ...(await orig<typeof import('../src/photos.ts')>()),
  downloadPhotos: vi.fn(async (urls: string[]) => urls.map((_, i) => `0${i + 1}.jpg`)),
}));

const textResult: TextResult = { verdict: 'yes', score: 8, reasons: ['ок'], red_flags: [], extracted: {}, summary_uk: 'тест' };
const photoResult: PhotoResult = {
  score: 8, renovation: '', kitchen: '', bathroom: '', windows: '', light: '', furniture: 'є', furnished: 'yes',
  red_flags: [], photos_look_real: true, summary_uk: 'фото',
};

const card = (id: string, over: Partial<ListingSummary> = {}): ListingSummary => ({
  source: 'bazos', id, url: `https://reality.bazos.sk/inzerat/${id}/x.php`, title: `Byt ${id}`, price: 600, priceText: '600 €',
  location: 'Košice', date: null, isTop: false, ...over,
});
const detail = (s: ListingSummary, over: Partial<Listing> = {}): Listing => ({
  source: s.source, id: s.id, url: s.url, title: s.title, price: s.price, priceText: s.priceText, location: s.location, date: s.date,
  description: `Opis ${s.id}`, photoUrls: ['https://www.bazos.sk/img/1/1/1.jpg'], ...over,
});

class FakeNotifier implements Notifier {
  listings: string[] = [];
  messages: string[] = [];
  fail = false;
  async sendListing(caption: string) {
    if (this.fail) throw new Error('Telegram sendMediaGroup: 429');
    this.listings.push(caption);
  }
  async sendMessage(text: string) {
    this.messages.push(text);
  }
}

const CITY = CITIES.kosice;
let db: Db;
let notifier: FakeNotifier;
let dataDir: string;
let alive: Record<string, boolean | null>;
let aliveCalls: string[];

const source = (cards: ListingSummary[], over: Partial<SourceAdapter> = {}): SourceAdapter => ({
  name: 'bazos',
  fetchSearch: async () => cards,
  parseLink: () => null,
  fetchListing: async (s) => detail(s),
  isAlive: async (url) => {
    const id = url.match(/inzerat\/(\w+)\//)![1];
    aliveCalls.push(id);
    return id in alive ? alive[id] : true;
  },
  ...over,
});
const makeRunner = (src: SourceAdapter | SourceAdapter[] = source([]), over: Partial<RunnerOptions> = {}) =>
  new Runner(db, notifier, {
    city: CITY, sources: [src].flat(), dataDir, shortlist: join(dataDir, 'shortlist.md'), dryRun: false, digest: false,
    recheck: new Set(), models: { text: 'sonnet', photo: 'haiku' }, efforts: { text: 'max', photo: undefined },
    photoScoreMin: 5, notifyScoreMin: 1, topPriceMax: Infinity, firstRunLimit: 40, heartbeatHour: 23, ...over,
  });
/** Повний прогін, як у main(): досилання → пошук і аналіз → підсумок. */
const run = async (runner: Runner, src: SourceAdapter[], limit = Infinity) => {
  await runner.resendUnsent();
  await runner.runSummary(await runner.processAll(src, limit));
};

/** Рядок у БД з готовими оцінками. */
const seed = (s: ListingSummary, status: 'matched' | 'rejected' | 'skipped_initial', raw = `Opis ${s.id}`) => {
  db.insertSummary(s, 'new', CITY.name);
  if (status !== 'skipped_initial') {
    db.saveDetails(detail(s, { description: raw }));
    db.saveTextResult(s.source, s.id, textResult);
    db.savePhotoResult(s.source, s.id, photoResult);
  }
  db.setStatus(s.source, s.id, status);
};
/** Баг 1: надіслане раніше, змінило ціну, знову підійшло, але Telegram відмовив → matched зі старим notified_at. */
const seedStuck = (id: string) => {
  seed(card(id, { price: 650, priceText: '650 €' }), 'matched');
  db.markNotified('bazos', id);
  db.touch(card(id), db.get('bazos', id)!);
  db.setStatus('bazos', id, 'matched');
  expect(db.get('bazos', id)).toMatchObject({ status: 'matched', notified_at: expect.any(String) });
};

beforeEach(() => {
  db = new Db(':memory:');
  notifier = new FakeNotifier();
  dataDir = mkdtempSync(join(tmpdir(), 'rent-runner-'));
  alive = {};
  aliveCalls = [];
  analyzed.text = [];
  analyzed.verdict = 'yes';
  analyzed.extracted = {};
  analyzed.score = 8;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('heartbeat і звірка', () => {
  it('heartbeat без мережі не валить прогін і не вважається надісланим', async () => {
    const send = vi.spyOn(notifier, 'sendMessage').mockRejectedValueOnce(new Error('fetch failed'));
    const runner = makeRunner(source([]), { heartbeatHour: 0 });
    await runner.heartbeat();
    expect(db.getMeta('heartbeat')).toBeUndefined();
    await runner.heartbeat();
    await runner.heartbeat();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('остання звірка — своя в кожного міста: інше місто не вважається звіреним', async () => {
    const src = source([card('1')]);
    const runner = makeRunner(src);
    await runner.processAll([src], Infinity);
    await runner.sync();
    expect(syncDue(db.getMeta(syncKey('Košice')))).toBe(false);
    expect(syncDue(db.getMeta(syncKey('Poprad')))).toBe(true);
  });
});

describe('досилання підхожих (баг 1)', () => {
  it('досилає matched навіть зі старим notified_at', async () => {
    seedStuck('1');
    await run(makeRunner(), []);
    expect(notifier.listings).toHaveLength(1);
    expect(db.get('bazos', '1')!.status).toBe('notified');
  });

  it('сторінки немає → видаляє з фото й не шле; невідомо → шле', async () => {
    seedStuck('1');
    seedStuck('2');
    alive = { 1: false, 2: null };
    const dir = photoDir(dataDir, 'bazos', '1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '01.jpg'), '');
    await run(makeRunner(), []);
    expect(db.get('bazos', '1')).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
    expect(db.get('bazos', '2')!.status).toBe('notified');
    expect(notifier.listings).toHaveLength(1);
  });

  it('dry-run нічого не видаляє і не позначає', async () => {
    seedStuck('1');
    seedStuck('2');
    alive = { 1: false };
    await run(makeRunner(source([]), { dryRun: true }), []);
    expect(aliveCalls).toEqual(['1', '2']);
    expect(db.get('bazos', '1')!.status).toBe('matched');
    expect(db.get('bazos', '2')!.status).toBe('matched');
  });

  it('digest не шле поштучно — недослані чекають звичайного прогону', async () => {
    seedStuck('1');
    await run(makeRunner(source([]), { digest: true }), []);
    expect(db.get('bazos', '1')!.status).toBe('matched');
  });
});

describe('підсумок із досиланням (баг 2)', () => {
  const old = card('9');
  beforeEach(() => seed(old, 'rejected'));

  it('нового немає: короткий підсумок показує дослані', async () => {
    seedStuck('1');
    const src = source([old]);
    await run(makeRunner(src), [src]);
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain('нових квартир не знайдено (у пошуку 1)');
    expect(notifier.messages[0]).toContain('📨 дослано з минулого разу: 1');
  });

  it('--limit 0 із чергою: рядок досилання є, нульових «підійшло/не підійшло» немає', async () => {
    seedStuck('1');
    const src = source([old, card('10')]);
    await run(makeRunner(src), [src], 0);
    expect(notifier.messages[0]).toContain('📨 дослано з минулого разу: 1');
    expect(notifier.messages[0]).toContain('У черзі ще: 1');
    expect(notifier.messages[0]).not.toContain('підійшло:');
  });

  it('невдале досилання не рахується як дослане', async () => {
    seedStuck('1');
    notifier.fail = true;
    const src = source([old]);
    await run(makeRunner(src), [src]);
    expect(notifier.messages[0]).not.toContain('дослано з минулого');
    expect(notifier.messages[0]).toContain('не вдалося надіслати в Telegram: 1');
    expect(db.get('bazos', '1')!.status).toBe('matched');
  });

  it('пошук упав, але щось дослано — підсумок усе одно є', async () => {
    seedStuck('1');
    await run(makeRunner(), []);
    expect(notifier.messages.join()).toContain('📨 дослано з минулого разу: 1');
  });

  it('нове проаналізовано і старе дослано — рахуються окремо', async () => {
    seedStuck('1');
    const src = source([old, card('10')]);
    await run(makeRunner(src), [src]);
    expect(notifier.messages[0]).toContain('✅ підійшло: 1');
    expect(notifier.messages[0]).toContain('📨 дослано з минулого разу: 1');
    expect(readFileSync(join(dataDir, 'shortlist.md'), 'utf-8').match(/^## /gm)).toHaveLength(2);
  });
});

describe('Telegram не блокує аналіз (баг 4)', () => {
  it('поки Telegram чекає, аналізуються наступні оголошення й джерела; підсумок — після всіх відправок', async () => {
    seedStuck('1');
    const order: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    notifier.sendListing = async (caption) => {
      await gate;
      order.push('listing');
      notifier.listings.push(caption);
    };
    notifier.sendMessage = async () => void order.push('summary');
    const a = source([card('10')]);
    const b = source([card('20', { source: 'nehnutelnosti' })], { name: 'nehnutelnosti' });
    const runner = makeRunner([a, b]);
    const done = run(runner, [a, b]);
    await vi.waitFor(() => expect(analyzed.text.map((t) => t.id)).toEqual(['10', '20']));
    expect(order).toEqual([]);
    release();
    await done;
    expect(order).toEqual(['listing', 'listing', 'listing', 'summary']); // підсумок разом зі спільним топом
    expect(db.get('bazos', '10')!.status).toBe('notified');
  });

  it('ціна змінилась, поки старе повідомлення чекало в черзі: зміна не губиться', async () => {
    seedStuck('1');
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    notifier.sendListing = async (caption) => {
      await gate;
      notifier.listings.push(caption);
    };
    const src = source([card('1', { price: 500, priceText: '500 €' })]);
    const done = run(makeRunner(src), [src], 0); // --limit 0: нова ціна лишається в черзі
    await vi.waitFor(() => expect(db.get('bazos', '1')!.price).toBe(500));
    release();
    await done;
    expect(db.get('bazos', '1')).toMatchObject({ status: 'new', price_changed: 1 });
  });
});

describe('--backlog: skipped_initial (баг 5)', () => {
  const skipped = ['1', '2', '3'].map((id) => card(id));
  beforeEach(() => skipped.forEach((s) => seed(s, 'skipped_initial')));
  const go = async (backlog: number, limit = Infinity, cards = [skipped[2], skipped[0], skipped[1], card('10')]) => {
    const src = source(cards);
    const runner = makeRunner(src);
    await runner.runSummary(await runner.processAll([src], limit, backlog));
    return analyzed.text.map((t) => t.id);
  };

  it('типово 0: не аналізуються, але підсумок про них каже', async () => {
    expect(await go(0)).toEqual(['10']);
    expect(notifier.messages[0]).toContain('💤 ще не аналізувались: 3');
  });
  it('після звичайної черги, у порядку пошуку, не більше N', async () => {
    expect(await go(2)).toEqual(['10', '3', '1']);
    expect(notifier.messages[0]).toContain('💤 ще не аналізувались: 1');
    expect(notifier.messages[0]).not.toContain('У черзі ще');
  });
  it('у межах --limit і лише ті, що є в пошуку', async () => {
    expect(await go(5, 2)).toEqual(['10', '3']);
    analyzed.text = [];
    expect(await go(5, Infinity, [skipped[1]])).toEqual(['2']);
  });
  it('нового немає: короткий підсумок теж показує 💤', async () => {
    await go(0, Infinity, [skipped[0]]);
    expect(notifier.messages[0]).toContain('нових квартир не знайдено');
    expect(notifier.messages[0]).toContain('💤 ще не аналізувались: 3');
  });
  it('спершу нові оголошення всіх джерел, потім відкладені', async () => {
    const a = source([skipped[0], card('10')]);
    const b = source([card('20', { source: 'nehnutelnosti' })], { name: 'nehnutelnosti' });
    await makeRunner([a, b]).processAll([a, b], 2, 5);
    expect(analyzed.text.map((t) => t.id)).toEqual(['10', '20']);
  });
});

describe('неповний пошук (баг 6)', () => {
  it('знайдене обробляється, попередження — у підсумку і в помилках прогону', async () => {
    const src = source([], {
      fetchSearch: async (_city, warn) => {
        warn?.('зібрано 1 з 152 оголошень');
        return [card('10')];
      },
    });
    const runner = makeRunner(src);
    await run(runner, [src]);
    expect(analyzed.text).toHaveLength(1);
    expect(notifier.messages[0]).toContain('⚠️ bazos: зібрано 1 з 152 оголошень');
    expect(runner.errors.join()).toContain('bazos: зібрано 1 з 152 оголошень');
  });
});

describe('повторна публікація на тому ж сайті (баг 8)', () => {
  const long = 'Ponúkam na prenájom zariadený dvojizbový byt s balkónom po kompletnej rekonštrukcii, voľný ihneď. '.repeat(3);
  const notifiedOld = (id: string, price = 600) => {
    seed(card(id, { price, priceText: `${price} €` }), 'matched', long);
    db.markNotified('bazos', id);
  };
  const go = async (cards = [card('new1')]) => {
    await new Promise((r) => setTimeout(r, 5)); // стара — не з цього прогону (last_seen раніше startedAt), тож у топ не йде
    const src = source(cards, { fetchListing: async (s) => detail(s, { description: long }) });
    const runner = makeRunner(src);
    await run(runner, [src]);
    return analyzed.text.map((t) => t.id);
  };

  it('стара сторінка зникла → вердикт переноситься, без Claude і без повідомлення; старий рядок прибрано', async () => {
    notifiedOld('old1');
    alive = { old1: false };
    expect(await go()).toEqual([]);
    expect(notifier.listings).toEqual([]);
    expect(db.get('bazos', 'new1')).toMatchObject({ status: 'notified', reject_reason: 'дублікат bazos:old1' });
    expect(db.get('bazos', 'old1')).toBeUndefined();
    expect(notifier.messages[0]).toContain('повторні публікації (не аналізую вдруге): 1');
  });
  it('стара відхилена за текстом → відхилено з тією ж причиною', async () => {
    seed(card('old1'), 'rejected', long);
    db.setStatus('bazos', 'old1', 'rejected', { reason: 'текст: garsónka' });
    alive = { old1: false };
    expect(await go()).toEqual([]);
    expect(db.get('bazos', 'new1')).toMatchObject({ status: 'rejected', reject_reason: 'текст: дублікат bazos:old1 — garsónka' });
  });
  it.each([true, null])('стара сторінка жива або невідомо (%s) → звичайний аналіз', async (state) => {
    notifiedOld('old1');
    alive = { old1: state };
    expect(await go()).toEqual(['new1']);
    expect(notifier.listings).toHaveLength(1);
    expect(db.get('bazos', 'old1')!.status).toBe('notified');
  });
  it('стара підійшла, але її так і не надіслали → аналізуємо й надсилаємо', async () => {
    seed(card('old1'), 'matched', long);
    alive = { old1: false };
    const src = source([card('new1')], { fetchListing: async (s) => detail(s, { description: long }) });
    await makeRunner(src).processAll([src], Infinity);
    expect(analyzed.text.map((t) => t.id)).toEqual(['new1']);
  });
  it('старих кілька з різною долею → не ясно, яка це квартира → аналіз', async () => {
    notifiedOld('old1');
    seed(card('old2'), 'rejected', long);
    db.setStatus('bazos', 'old2', 'rejected', { reason: 'немає фото' });
    alive = { old1: false, old2: false };
    expect(await go()).toEqual(['new1']);
  });
  it('інша ціна → аналіз без перевірки старої сторінки', async () => {
    notifiedOld('old1', 650);
    expect(await go()).toEqual(['new1']);
    expect(aliveCalls).toEqual([]);
  });
  it('дві нові з тим самим текстом: повторною вважається лише одна', async () => {
    notifiedOld('old1');
    alive = { old1: false };
    expect(await go([card('new1'), card('new2')])).toHaveLength(1);
  });
});

describe('порожня ціна на сторінці оголошення (баг 9)', () => {
  it('лишається ціна з картки — і в аналізі, і в БД, без хибної зміни ціни далі', async () => {
    const src = source([card('10')], { fetchListing: async (s) => detail(s, { price: null, priceText: '' }) });
    await run(makeRunner(src), [src]);
    expect(analyzed.text).toEqual([{ id: '10', priceText: '600 €' }]);
    expect(db.get('bazos', '10')).toMatchObject({ price: 600, price_text: '600 €', price_changed: 0 });
    await run(makeRunner(src), [src]);
    expect(analyzed.text).toHaveLength(1);
  });
});

describe('«немає фото», а в пошуку з\'явилась мініатюра (баг 10)', () => {
  const noPhotos = (s: ListingSummary) => Promise.resolve(detail(s, { photoUrls: [] }));
  const go = async (s: ListingSummary, over: Partial<SourceAdapter> = {}, limit = Infinity) => {
    const src = source([s], over);
    await run(makeRunner(src), [src], limit);
  };
  beforeEach(async () => {
    await go(card('10', { hasPhoto: false }), { fetchListing: noPhotos });
    expect(db.get('bazos', '10')).toMatchObject({ status: 'rejected', reject_reason: 'немає фото' });
    analyzed.text = [];
  });

  it('без мініатюри не чіпаємо; з мініатюрою — аналізуємо знову', async () => {
    await go(card('10', { hasPhoto: false }));
    expect(analyzed.text).toHaveLength(0);
    await go(card('10', { hasPhoto: true }));
    expect(db.get('bazos', '10')!.status).toBe('notified');
  });
  it('на сторінці фото так і немає → лише одна повторна спроба', async () => {
    for (let i = 0; i < 3; i++) await go(card('10', { hasPhoto: true }), { fetchListing: noPhotos });
    expect(analyzed.text).toHaveLength(1);
    expect(db.get('bazos', '10')!.reject_reason).toBe('немає фото');
  });
  it('--limit 0 не з\'їдає повторну спробу', async () => {
    await go(card('10', { hasPhoto: true }), {}, 0);
    expect(analyzed.text).toHaveLength(0);
    await go(card('10', { hasPhoto: true }));
    expect(db.get('bazos', '10')!.status).toBe('notified');
  });
  it('відхилене з іншої причини не повертається', async () => {
    db.setStatus('bazos', '10', 'rejected', { reason: 'текст: garsónka' });
    await go(card('10', { hasPhoto: true }));
    expect(analyzed.text).toHaveLength(0);
  });
});

describe('гонка досилання з новою ціною; dry-run; лог підсумку', () => {
  it('стара відправка не позначає надісланим оголошення, переоцінене за новою ціною', async () => {
    seedStuck('1');
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    notifier.sendListing = async () => {
      const first = ++n === 1;
      await gate;
      if (!first) throw new Error('Telegram sendMediaGroup: 429');
    };
    const src = source([card('1', { price: 500, priceText: '500 €' })]);
    const done = run(makeRunner(src), [src]);
    await vi.waitFor(() => expect(n).toBe(2));
    release();
    await done;
    expect(db.get('bazos', '1')).toMatchObject({ status: 'matched', price: 500, price_changed: 1 }); // дошлеться наступного разу
  });

  it('повторна публікація в dry-run не видаляє старий рядок', async () => {
    const long = 'Ponúkam na prenájom zariadený dvojizbový byt s balkónom po kompletnej rekonštrukcii, voľný ihneď. '.repeat(3);
    seed(card('old1'), 'matched', long);
    db.markNotified('bazos', 'old1');
    alive = { old1: false };
    const src = source([card('new1')], { fetchListing: async (s) => detail(s, { description: long }) });
    await makeRunner(src, { dryRun: true }).processAll([src], Infinity);
    expect(db.get('bazos', 'new1')!.reject_reason).toBe('дублікат bazos:old1');
    expect(db.get('bazos', 'old1')).toBeDefined();
  });

  it('текст підсумку потрапляє в лог', async () => {
    seedStuck('1');
    const src = source([card('10')]);
    await run(makeRunner(src), [src], 0);
    expect(vi.mocked(console.log).mock.calls.join('\n')).toContain('📨 дослано з минулого разу: 1');
  });
});

describe('поріг для окремих повідомлень', () => {
  const weak = (cards: ListingSummary[], over: Partial<RunnerOptions> = {}) => {
    analyzed.score = 6;
    const src = source(cards);
    return run(makeRunner(src, { notifyScoreMin: 7, ...over }), [src]);
  };

  it('слабші йдуть одним списком перед підсумком, позначаються надісланими й потрапляють у shortlist', async () => {
    await weak([card('10'), card('11')]);
    expect(notifier.listings).toEqual([]);
    expect(notifier.messages[0]).toContain('📋');
    expect(notifier.messages[0]).toContain('/inzerat/10/');
    expect(notifier.messages[0]).toContain('/inzerat/11/');
    expect(notifier.messages[1]).toContain('✅ підійшло: 2');
    expect(notifier.messages[1]).toContain('📋 списком (оцінка тексту нижче 7): 2');
    expect(db.get('bazos', '10')!.status).toBe('notified');
    expect(readFileSync(join(dataDir, 'shortlist.md'), 'utf-8').match(/^## /gm)).toHaveLength(2);
  });
  it('оцінка на порозі → окреме повідомлення', async () => {
    await weak([card('10')], { notifyScoreMin: 6 });
    expect(notifier.listings).toHaveLength(1);
  });
  it('список не надіслався → лишаються matched, наступний запуск шле їх списком, навіть якщо нового немає', async () => {
    const real = notifier.sendMessage.bind(notifier);
    notifier.sendMessage = async (t) => {
      if (t.startsWith('📋')) throw new Error('Telegram sendMessage: 500');
      return real(t);
    };
    await weak([card('10')]);
    expect(db.get('bazos', '10')!.status).toBe('matched');
    expect(notifier.messages[0]).toContain('не вдалося надіслати в Telegram: 1');
    notifier.sendMessage = real;
    notifier.messages = [];
    await weak([card('10')]);
    expect(notifier.listings).toEqual([]);
    expect(notifier.messages[0]).toMatch(/^📋/);
    expect(notifier.messages[1]).toContain('нових квартир не знайдено');
    expect(db.get('bazos', '10')!.status).toBe('notified');
  });
  it('dry-run показує список, але не позначає', async () => {
    await weak([card('10')], { dryRun: true });
    expect(notifier.messages[0]).toMatch(/^📋/);
    expect(db.get('bazos', '10')!.status).toBe('matched');
  });
  it('довгий список ділиться на повідомлення до 4096 символів', async () => {
    await weak(Array.from({ length: 60 }, (_, i) => card(String(100 + i), { title: 'Ž'.repeat(80) })), { firstRunLimit: 100 });
    const lists = notifier.messages.filter((m) => m.startsWith('📋') && m.includes('inzerat'));
    expect(lists.length).toBeGreaterThan(1);
    expect(lists.every((m) => m.replace(/<[^>]+>/g, '').length <= 4096)).toBe(true);
    expect(lists.join().match(/<a href/g)).toHaveLength(60);
  });
});

describe('історія цін', () => {
  it('накопичується через прогони й показується в повідомленні', async () => {
    for (const p of [700, 650, 600]) {
      const src = source([card('10', { price: p, priceText: `${p} €` })]);
      await run(makeRunner(src), [src]);
    }
    expect(db.priceHistory('bazos', '10').map((h) => h.price)).toEqual([700, 650, 600]);
    expect(notifier.listings[0]).not.toContain('700 →');
    expect(notifier.listings[2]).toContain('🔻 Ціна: 700 → 650 → 600 €');
    expect(notifier.messages.at(-1)).toContain('🔻 700 → 650 → 600 €');
  });
});

describe('пам\'ять про видалені', () => {
  const long = 'Ponúkam na prenájom zariadený dvojizbový byt s balkónom po kompletnej rekonštrukcii, voľný ihneď. '.repeat(3);
  const go = async (cards: ListingSummary[]) => {
    const src = source(cards, { fetchListing: async (s) => detail(s, { description: long }) });
    await run(makeRunner(src), [src]);
    return analyzed.text.map((t) => t.id);
  };
  const removed = (id: string, status: 'matched' | 'rejected' | 'notified' = 'notified') => {
    seed(card(id), status === 'notified' ? 'matched' : status, long);
    if (status === 'notified') db.markNotified('bazos', id);
    if (status === 'rejected') db.setStatus('bazos', id, 'rejected', { reason: 'текст: garsónka' });
    makeRunner().removeListing('bazos', id);
    expect(db.get('bazos', id)).toBeUndefined();
  };

  it('публікація після звірки впізнається без запиту до старої сторінки', async () => {
    removed('old1');
    expect(await go([card('new1')])).toEqual([]);
    expect(aliveCalls).toEqual([]);
    expect(notifier.listings).toEqual([]);
    expect(db.get('bazos', 'new1')).toMatchObject({ status: 'notified', reject_reason: 'дублікат bazos:old1' });
  });
  it('відхилене переноситься з причиною; те саме оголошення повернулось під своїм ID', async () => {
    removed('old1', 'rejected');
    expect(await go([card('old1')])).toEqual([]);
    expect(db.get('bazos', 'old1')).toMatchObject({ status: 'rejected', reject_reason: 'текст: дублікат bazos:old1 — garsónka' });
  });
  it('підійшло, але не було надіслане → пам\'ять його не приховує', async () => {
    removed('old1', 'matched');
    expect(await go([card('new1')])).toEqual(['new1']);
  });
  it('дві нові з тим самим текстом: запис використовується один раз — і зараз, і наступного прогону', async () => {
    removed('old1');
    expect(await go([card('new1'), card('new2')])).toHaveLength(1);
    expect(await go([card('new1'), card('new2'), card('new3')])).toHaveLength(2);
  });
  it('інша ціна → звичайний аналіз; старші за 60 днів забуваються', async () => {
    removed('old1');
    expect(await go([card('new1', { price: 500, priceText: '500 €' })])).toEqual(['new1']);
    expect(db.forgetOldRemoved(new Date(Date.now() + 61 * 86_400_000))).toBe(1);
  });
  it('історія цін переходить до нової публікації', async () => {
    seed(card('old1', { price: 650, priceText: '650 €' }), 'matched', long);
    db.touch(card('old1'), db.get('bazos', 'old1')!);
    db.setStatus('bazos', 'old1', 'matched');
    db.markNotified('bazos', 'old1');
    makeRunner().removeListing('bazos', 'old1');
    await go([card('new1')]);
    expect(db.priceHistory('bazos', 'new1').map((h) => h.price)).toEqual([650, 600]);
  });
});

describe('спільний топ з усіх сайтів', () => {
  const two = (a: ListingSummary[], b: ListingSummary[]) => [source(a), source(b, { name: 'nehnutelnosti' })];
  const neh = (id: string, over: Partial<ListingSummary> = {}) => card(id, { source: 'nehnutelnosti', ...over });
  const go = async (srcs: SourceAdapter[], scores: Record<string, number> = {}, over: Partial<RunnerOptions> = {}) => {
    const runner = makeRunner(srcs, over);
    await runner.processAll(srcs, Infinity);
    for (const [id, score] of Object.entries(scores)) {
      const src = db.get('bazos', id) ? 'bazos' : 'nehnutelnosti';
      db.saveTextResult(src, id, { ...textResult, score });
    }
    await runner.settle();
    await runner.runSummary(0);
    return notifier.messages.filter((m) => m.includes('🏆'));
  };
  const ids = (msg: string) => [...msg.matchAll(/inzerat\/(\w+)\//g)].map((m) => m[1]);

  it('одне повідомлення; порядок за балами, а не за сайтами', async () => {
    const tops = await go(two([card('b1'), card('b2')], [neh('n1'), neh('n2')]), { b1: 9, n1: 8, b2: 7, n2: 10 });
    expect(tops).toHaveLength(1);
    expect(ids(tops[0])).toEqual(['n2', 'b1', 'n1', 'b2']);
  });
  it('не більше 12 разом', async () => {
    const many = (p: string, make: typeof card) => Array.from({ length: 8 }, (_, i) => make(`${p}${i}`));
    const [msg] = await go(two(many('b', card), many('n', neh)));
    expect(msg).toContain('Топ-12 зараз');
    expect(ids(msg)).toHaveLength(12);
  });
  it('--top N: у топі не більше N', async () => {
    const [msg] = await go(two(Array.from({ length: 5 }, (_, i) => card(`b${i}`)), [neh('n1')]), {}, { topN: 3 });
    expect(msg).toContain('Топ-3 зараз');
    expect(ids(msg)).toHaveLength(3);
  });
  it('різні тексти, але ті самі ціна, кімнати, площа й вулиця — один раз у топі; окремі повідомлення обидва', async () => {
    analyzed.extracted = { rooms: 2, area_m2: 46, district_or_street: 'Dlhé Hony' };
    const [msg] = await go(two([card('b1')], [neh('n1')]));
    expect(ids(msg)).toHaveLength(1);
    expect(notifier.listings).toHaveLength(2);
  });
  it('той самий сайт, інша ціна або невідома площа → не об\'єднуються', async () => {
    const ex = { rooms: 2, area_m2: 46, district_or_street: 'Dlhé Hony' };
    const item = (row: ListingSummary, over = {}) => ({ row, text: { ...textResult, extracted: { ...ex, ...over } } }) as unknown as Parameters<typeof looksSameFlat>[0];
    expect(looksSameFlat(item(card('1')), item(neh('2'), { district_or_street: 'dlhe hony' }))).toBe(true);
    expect(looksSameFlat(item(card('1')), item(card('2')))).toBe(false);
    expect(looksSameFlat(item(card('1')), item(neh('2', { price: 610 })))).toBe(false);
    expect(looksSameFlat(item(card('1'), { area_m2: null }), item(neh('2'), { area_m2: null }))).toBe(false);
  });
  it('та сама квартира на двох сайтах — один раз; якщо перша зникла — лишається друга', async () => {
    for (const gone of [false, true]) {
      const [b, n] = gone ? ['b2', 'n2'] : ['b1', 'n1'];
      const srcs = two([card(b)], [neh(n)]);
      const runner = makeRunner(srcs);
      await runner.processAll([srcs[0]], Infinity);
      await runner.settle();
      db.insertSummary(neh(n), 'new', CITY.name);
      db.markDuplicateMatch('nehnutelnosti', n, db.get('bazos', b)!, `дублікат bazos:${b}`);
      if (gone) { (runner as unknown as { openedNow: Set<string> }).openedNow.clear(); alive[b] = false; }
      const msg = await runner.topMessage();
      expect(ids(msg)).toHaveLength(1);
      if (gone) expect(ids(msg)).toEqual([n]);
      db.remove('nehnutelnosti', n);
      if (!gone) db.remove('bazos', b);
    }
  });
});

describe('топ лише до межі ціни', () => {
  const top = async (extracted: Record<string, unknown>, price: number | null = 650) => {
    analyzed.extracted = extracted;
    const src = source([card('10', { price, priceText: price === null ? 'Dohodou' : `${price} €` })]);
    await run(makeRunner(src, { topPriceMax: 800 }), [src]);
    return notifier.messages.at(-1)!;
  };
  it('рахується місячна сума з енергіями, якщо вона відома', async () => {
    expect(await top({ rent_eur: 650, energies_eur: 295, total_monthly_eur: 945 })).not.toContain('🏆');
    expect(notifier.listings).toHaveLength(1); // окреме повідомлення не залежить від межі топу
  });
  it('рівно 800, сума невідома або ціни немає → лишається; межа видна в заголовку', async () => {
    expect(await top({ total_monthly_eur: 800 })).toContain('🏆 <b>Топ-1 зараз · Košice · до 800 €</b>');
  });
  it('без енергій порівнюється оренда, невідома ціна не викидається', async () => {
    expect(await top({ rent_eur: 780 })).toContain('🏆');
  });
  it('ціни немає зовсім', async () => {
    expect(await top({}, null)).toContain('🏆');
  });
});
