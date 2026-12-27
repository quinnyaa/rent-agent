import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoResult, TextResult } from '../src/analyze/schemas.ts';
import { CITIES } from '../src/cities.ts';
import { ClaudeLimitError } from '../src/claude.ts';
import { Db } from '../src/db.ts';
import { HttpError } from '../src/http.ts';
import { cityOf, LinkChecker } from '../src/links.ts';
import { listPhotos, photoDir } from '../src/photos.ts';
import type { Listing, SourceAdapter } from '../src/sources/types.ts';
import type { Notifier } from '../src/telegram.ts';

const mock = vi.hoisted(() => ({ text: [] as { id: string; city: string; budget?: number }[], photo: [] as string[], downloads: 0, downloadOk: true, limit: false }));
const textResult: TextResult = { verdict: 'yes', score: 8, reasons: ['тихий район'], red_flags: [], extracted: {}, summary_uk: 'тест' };
const badText: TextResult = {
  ...textResult, verdict: 'no', score: 2, red_flags: ['Не виконано: площа від 40 м² — 28 м²'],
  must_have: [{ requirement: 'площа від 40 м²', met: false, evidence: '28 м²' }, { requirement: 'оренда до 800 €', met: true, evidence: '600 €' }],
};
const photoResult: PhotoResult = {
  score: 8, renovation: '', kitchen: '', bathroom: '', windows: '', light: '', furniture: 'є', furnished: 'yes', red_flags: [], photos_look_real: true, summary_uk: 'фото',
};
let nextText = textResult;
let nextPhoto = photoResult;
vi.mock('../src/analyze/index.ts', async (orig) => ({
  ...(await orig<typeof import('../src/analyze/index.ts')>()),
  analyzeText: vi.fn(async (l: Listing, _p, city: string, _m, _e, _log, _taste, budget?: number) => {
    if (mock.limit) throw new ClaudeLimitError('usage limit');
    mock.text.push({ id: l.id, city, budget });
    return nextText;
  }),
  analyzePhotos: vi.fn(async (l: Listing) => {
    mock.photo.push(l.id);
    return nextPhoto;
  }),
}));
vi.mock('../src/photos.ts', async (orig) => ({
  ...(await orig<typeof import('../src/photos.ts')>()),
  downloadPhotos: vi.fn(async (_urls: string[], dir: string) => {
    mock.downloads++;
    if (!mock.downloadOk) return [];
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '01.jpg'), '');
    return ['01.jpg'];
  }),
}));

const URL1 = 'https://reality.bazos.sk/inzerat/1/x.php';
const listing: Listing = {
  source: 'bazos', id: '1', url: URL1, title: 'Byt', price: 600, priceText: '600 €', location: 'Košice 040 01', date: null,
  description: 'Opis', photoUrls: ['https://www.bazos.sk/img/1/1/1.jpg'],
};
let db: Db;
let dataDir: string;
let sent: { caption: string; photos: string[]; replyTo?: number }[];
let messages: string[];
let fetchListing: ReturnType<typeof vi.fn<SourceAdapter['fetchListing']>>;

const notifier: Notifier = {
  sendListing: async (caption, photos, _vote, replyTo) => void sent.push({ caption, photos, replyTo }),
  sendMessage: async (text) => void messages.push(text),
};
const drain = (free = true) => {
  const source: SourceAdapter = { name: 'bazos', fetchSearch: async () => [], parseLink: () => null, fetchListing, isAlive: async () => true };
  return new LinkChecker(db, notifier, {
    sources: [source], dataDir, shortlist: join(dataDir, 's.md'), models: { text: 'sonnet', photo: 'haiku' }, efforts: { text: 'max', photo: undefined },
    photoScoreMin: 5, city: CITIES.poprad, budgetFor: (c) => (c.key === 'kosice' ? 700 : undefined), log: () => {},
  }).drain(() => free);
};
const seed = (status: 'notified' | 'rejected' | 'matched', text: TextResult, photo: PhotoResult | null, reason?: string) => {
  db.insertSummary({ ...listing, isTop: false }, 'new', 'Košice');
  db.saveDetails(listing);
  db.saveTextResult('bazos', '1', text);
  db.savePhotoResult('bazos', '1', photo);
  db.setStatus('bazos', '1', status, { reason });
};
const onDisk = () => {
  const dir = photoDir(dataDir, 'bazos', '1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '01.jpg'), '');
};

beforeEach(() => {
  db = new Db(':memory:');
  dataDir = mkdtempSync(join(tmpdir(), 'rent-links-'));
  sent = [];
  messages = [];
  Object.assign(mock, { text: [], photo: [], downloads: 0, downloadOk: true, limit: false });
  nextText = textResult;
  nextPhoto = photoResult;
  fetchListing = vi.fn<SourceAdapter['fetchListing']>(async () => listing);
  db.addLink('bazos', '1', URL1, 9);
});

describe('посилання з чату: вже в БД', () => {
  it('готове надсилається з БД без сайту й Claude — навіть під час прогону', async () => {
    seed('notified', textResult, photoResult);
    onDisk();
    await drain(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ replyTo: 9, photos: [expect.stringContaining('01.jpg')] });
    expect(sent[0].caption).toContain('✅ За критеріями');
    expect(sent[0].caption).toContain('Уже було в базі');
    expect([fetchListing.mock.calls.length, mock.text.length, mock.photo.length]).toEqual([0, 0, 0]);
    expect(db.dueLinks()).toEqual([]);
  });
  it('відхилене за текстом: оцінює лише фото, статус не міняє', async () => {
    seed('rejected', badText, null, 'текст: мала');
    await drain();
    expect([mock.text, mock.photo]).toEqual([[], ['1']]);
    expect(sent[0].caption).toMatch(/^❌ Не за критеріями:\n• площа від 40 м² — 28 м²\n/);
    expect(sent[0].caption).toContain('Фото 8/10');
    expect(db.get('bazos', '1')).toMatchObject({ status: 'rejected', reject_reason: 'текст: мала' });
  });
  it('надіслане до вимоги про меблі: без меблів за текстом → не за критеріями', async () => {
    seed('notified', { ...textResult, extracted: { furnished: 'no' } }, photoResult);
    onDisk();
    await drain(false);
    expect(sent[0].caption).toContain('❌ Не за критеріями:\n• квартира без меблів');
  });
  it('дублікат без фото на диску: завантажує їх, примітка — не причина відмови', async () => {
    seed('notified', textResult, photoResult, 'дублікат nehnutelnosti:x');
    await drain();
    expect(mock.downloads).toBe(1);
    expect(mock.photo).toEqual([]);
    expect(sent[0].photos).toHaveLength(1);
    expect(sent[0].caption).not.toContain('❌');
  });
  it('matched після відправки стає notified, щоб прогін не надіслав удруге', async () => {
    seed('matched', textResult, photoResult);
    onDisk();
    await drain(false);
    expect(sent).toHaveLength(0);
    await drain();
    expect(db.get('bazos', '1')!.status).toBe('notified');
  });
});

describe('посилання з чату: нове', () => {
  it('не за критеріями → фото все одно оцінюються, результат надходить; місто й бюджет — з локації', async () => {
    nextText = badText;
    await drain();
    expect(mock.text).toEqual([{ id: '1', city: 'Košice', budget: 700 }]);
    expect(mock.photo).toEqual(['1']);
    expect(sent[0].caption).toContain('❌ Не за критеріями');
    expect(sent[0].caption).not.toContain('✅');
    expect(db.get('bazos', '1')).toMatchObject({ status: 'rejected', city: 'Košice', requested: 1 });
  });
  it('підходить → notified і shortlist', async () => {
    await drain();
    expect(sent[0].caption).toContain('✅ За критеріями');
    expect(db.get('bazos', '1')!.status).toBe('notified');
  });
  it('погані фото, без меблів, без фото — причини в повідомленні', async () => {
    nextPhoto = { ...photoResult, score: 3, furnished: 'no', summary_uk: 'старий ремонт' };
    await drain();
    expect(sent[0].caption).toContain('фото 3/10 (поріг 5): старий ремонт');
    expect(sent[0].caption).toContain('без меблів');
    expect(db.get('bazos', '1')!.reject_reason).toMatch(/^фото 3\/10/);
  });
  it('оголошення без фото → текстом', async () => {
    fetchListing.mockResolvedValue({ ...listing, photoUrls: [] });
    await drain();
    expect(sent[0]).toMatchObject({ photos: [] });
    expect(sent[0].caption).toContain('немає фото');
    expect(db.get('bazos', '1')).toMatchObject({ status: 'rejected', reject_reason: 'немає фото' });
  });
  it('фото не завантажились → результат за текстом із приміткою', async () => {
    mock.downloadOk = false;
    await drain();
    expect(sent[0].caption).toContain('Фото не завантажились');
    expect(sent[0].caption).not.toContain('✅ За критеріями');
    expect(listPhotos(photoDir(dataDir, 'bazos', '1'))).toEqual([]);
  });
  it('під час прогону чекає', async () => {
    await drain(false);
    expect(fetchListing).not.toHaveBeenCalled();
    expect(db.dueLinks()).toHaveLength(1);
  });
  it('видалене → відповідь, у БД нічого', async () => {
    fetchListing.mockRejectedValue(new HttpError(410, URL1));
    await drain();
    expect(messages[0]).toContain('вже немає');
    expect(db.get('bazos', '1')).toBeUndefined();
    expect(db.dueLinks()).toEqual([]);
  });
  it('перший прогін міста лишається першим', async () => {
    await drain();
    expect(db.isEmpty('bazos', 'Košice')).toBe(true);
    expect(db.isEmpty('bazos')).toBe(true);
  });
});

describe('посилання з чату: збої', () => {
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    return () => void vi.useRealTimers();
  });
  it('ліміт Claude: одне попередження, повтор пізніше, потім результат', async () => {
    mock.limit = true;
    await drain();
    await drain();
    expect(fetchListing).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 4; i++) {
      later(31 * 60_000);
      await drain();
    }
    expect(messages).toHaveLength(1);
    mock.limit = false;
    later(31 * 60_000);
    await drain();
    expect(sent).toHaveLength(1);
    expect(db.dueLinks()).toEqual([]);
  });
  it('інша помилка: три спроби, тоді остаточна відповідь', async () => {
    fetchListing.mockRejectedValue(new Error('fetch failed'));
    for (let i = 0; i < 4; i++) {
      await drain();
      later(6 * 60_000);
    }
    expect(fetchListing).toHaveBeenCalledTimes(3);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain('Не вдалося перевірити');
  });
});

it('підпис ≤ 1024 символів, блок причин не обрізається', async () => {
  const long = 'дуже довга причина '.repeat(20);
  nextText = { ...badText, summary_uk: long, reasons: [long, long], red_flags: [long], must_have: [1, 2, 3, 4].map((n) => ({ requirement: `вимога ${n}`, met: false, evidence: long })),
    extracted: { district_or_street: long, heating: long, furnished: long, parking: long, pets: long, landlord_type: long, floor: long, available_from: long, min_term: long } };
  await drain();
  expect(sent[0].caption.length).toBeLessThanOrEqual(1024);
  expect(sent[0].caption).toContain('вимога 4');
  expect(sent[0].caption.endsWith(URL1)).toBe(true);
});

it('місто з локації: без діакритики, невідоме → вибране', () => {
  expect(cityOf('Kosice - Staré Mesto', CITIES.poprad).key).toBe('kosice');
  expect(cityOf('Svit, okres Poprad', CITIES.kosice).key).toBe('poprad');
  expect(cityOf('Popradská, Košice-Západ, okres Košice II', CITIES.poprad).key).toBe('kosice');
  expect(cityOf('Prešovská, Košice', CITIES.poprad).key).toBe('kosice');
  expect(cityOf('Trnava', CITIES.presov).key).toBe('presov');
});
