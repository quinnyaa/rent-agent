import { describe, expect, it, vi } from 'vitest';
import { buildTextPrompt, enforceMustHave, fillTemplate, isUnfurnished } from '../src/analyze/index.ts';
import { PhotoResultSchema, TextResultSchema, type PhotoResult, type TextResult } from '../src/analyze/schemas.ts';
import { extractJson } from '../src/claude.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db, type ListingRow } from '../src/db.ts';
import type { ListingSummary } from '../src/sources/types.ts';
import { buildCaption, DISHWASHER_BONUS, formatTop, splitMessage, fitsMessage, moveIn, pickPhotos, priceTrail, rankTop, topScore } from '../src/telegram.ts';
import { AUTO_SYNC_INTERVAL_MS, syncDue, syncGone, syncLine } from '../src/sync.ts';
import { duplicateNote, findTwin, isDuplicateNote, MIN_FINGERPRINT, textFingerprint, twinOutcome } from '../src/dedup.ts';

const text: TextResult = {
  verdict: 'yes',
  score: 8,
  reasons: ['Мебльована', '2 кімнати', 'Новобудова з ліфтом'],
  red_flags: ['Застава 2 місяці'],
  extracted: {
    rooms: 2, area_m2: 50, rent_eur: 550, energies_eur: 140, total_monthly_eur: 690, deposit_eur: 1100,
    heating: 'газовий котел', air_conditioning: null, dishwasher: null, furnished: 'yes', district_or_street: 'Starý Juh',
    floor: null, elevator: true, pets: 'ні', available_from: '1.12.2026', min_term: null, landlord_type: 'owner',
  },
  summary_uk: 'Мебльована 2-кімнатна у новобудові на Старому Юзі.',
};
const photo: PhotoResult = {
  score: 7, renovation: 'новий', kitchen: 'сучасна', bathroom: 'душ', windows: 'пластикові', light: 'світло',
  furniture: 'повністю', red_flags: [], photos_look_real: true, summary_uk: 'Свіжий ремонт.', best_photos: [3, 1, 5],
};
const row = {
  source: 'bazos', id: '1', url: 'https://reality.bazos.sk/inzerat/1/x.php', title: 'Byt', price: 550,
  price_text: '550 €', price_prev: 600, price_changed: 1,
} as ListingRow;

describe('extractJson', () => {
  it('знімає ```json-обгортку', () => expect(extractJson('```json\n{"ok": true}\n```')).toEqual({ ok: true }));
  it('терпить текст навколо', () => expect(extractJson('Ось: {"a": {"b": 1}} готово')).toEqual({ a: { b: 1 } }));
  it('кидає помилку без JSON', () => expect(() => extractJson('нічого')).toThrow());
});

describe('схема тексту', () => {
  it('приймає рядкові числа і null', () => {
    const r = TextResultSchema.safeParse({ ...text, score: '7', extracted: { ...text.extracted, area_m2: 'cca 50' } });
    expect(r.success).toBe(true);
  });
  it('відхиляє неправильний вердикт', () => {
    expect(TextResultSchema.safeParse({ ...text, verdict: 'ok' }).success).toBe(false);
  });
});

describe('buildCaption', () => {
  it('формує підпис у потрібному форматі', () => {
    const c = buildCaption(row, text, photo);
    expect(c.startsWith(`📍 ${row.city}\n🏠 `)).toBe(true);
    expect(formatTop([{ row, text, photo }], undefined, { city: 'Košice' })).toContain('Топ-1 зараз · Košice');
    expect(c).toContain('🏠 2-кімн. · 50 м² · Starý Juh\n💶 550 € + 140 € = 690 €\n💰 Застава: 1100 €');
    expect(c).toContain('🔥 Опалення: газовий котел');
    expect(c).toContain('🍽 Посудомийка: не вказано');
    expect(c).toContain('🛋 Меблі: повністю');
    expect(c).toContain('🏢 Поверх: не вказано, ліфт є');
    expect(c).toContain('👤 Здає: власник');
    expect(c).toContain('✅ Мебльована\n✅ 2 кімнати');
    expect(c).toContain('⚠️ Застава 2 місяці');
    expect(c).toContain('⭐ Текст 8/10 · Фото 7/10 · 🔻 600 → 550 €');
    expect(c.endsWith(row.url)).toBe(true);
  });
  it('невідоме опалення → «не вказано», порожні другорядні пункти не показуються', () => {
    const t = { ...text, extracted: { ...text.extracted, heating: null, pets: null, available_from: null, landlord_type: null } };
    const c = buildCaption(row, t, photo);
    expect(c).toContain('🔥 Опалення: не вказано');
    expect(c).not.toContain('🐾');
    // Заїзд, термін і заставу користувач хоче бачити завжди
    expect(c).toContain('📅 Заїзд: не вказано · термін: не вказано');
    expect(c).not.toContain('👤');
  });
  it('при довгих текстах факти лишаються', () => {
    const long = { ...text, summary_uk: 'x'.repeat(900), reasons: Array(5).fill('y'.repeat(300)), red_flags: Array(5).fill('z'.repeat(300)) };
    const c = buildCaption(row, long, photo);
    expect(c.length).toBeLessThanOrEqual(1024);
    expect(c).toContain('🔥 Опалення: газовий котел');
    expect(c).toContain('🍽 Посудомийка');
  });
  it('не перевищує 1024 символи', () => {
    const long = { ...text, summary_uk: 'x'.repeat(900), reasons: Array(5).fill('y'.repeat(300)) };
    expect(buildCaption(row, long, photo).length).toBeLessThanOrEqual(1024);
  });
  it('енергії 0 → «з енергіями»', () => {
    const t = { ...text, extracted: { ...text.extracted, energies_eur: 0, total_monthly_eur: 550 } };
    expect(buildCaption(row, t, photo)).toContain('550 € з енергіями');
  });
  it('без 🔻, якщо ціна зросла', () => {
    expect(buildCaption({ ...row, price_prev: 500 }, text, photo)).not.toContain('🔻');
  });
  it('відмітка підлогового опалення лише коли воно є', () => {
    const t = { ...text, extracted: { ...text.extracted, floor_heating: true } };
    expect(buildCaption(row, t, photo)).toContain('♨️ Підлогове опалення: є');
    expect(formatTop([{ row, text: t, photo }]).split('\n\n')[1]).toContain('♨️');
    expect(formatTop([{ row, text, photo }]).split('\n\n')[1]).not.toContain('♨️');
    expect(buildCaption(row, text, photo)).toContain('♨️ Підлогове опалення: не вказано');
  });
  it('відмітка посудомийки лише коли вона є', () => {
    const t = { ...text, extracted: { ...text.extracted, dishwasher: true } };
    expect(buildCaption(row, t, photo)).toContain('🍽 Посудомийка: є');
    expect(formatTop([{ row, text: t, photo }]).split('\n\n')[1]).toContain('🍽');
    expect(formatTop([{ row, text, photo }]).split('\n\n')[1]).not.toContain('🍽');
    // Текст мовчить, але посудомийку видно на фото
    const seen = { ...photo, seen: { dishwasher: true, washing_machine: null } };
    expect(buildCaption(row, text, seen)).toContain('🍽 Посудомийка: є (на фото)');
    expect(buildCaption(row, text, seen)).toContain('🧺 Пральна машина: не вказано');
    expect(formatTop([{ row, text, photo: seen }]).split('\n\n')[1]).toContain('🍽');
    expect(topScore({ row, text, photo: seen })).toBe(topScore({ row, text, photo }) + DISHWASHER_BONUS);
    // Текст прямо каже «немає» — фото його не перекриває
    const no = { ...text, extracted: { ...text.extracted, dishwasher: false } };
    expect(buildCaption(row, no, seen)).toContain('🍽 Посудомийка: немає');
    // Старі записи без поля
    const { dishwasher: _, ...old } = text.extracted;
    expect(buildCaption(row, { ...text, extracted: old }, photo)).toContain('🍽 Посудомийка: не вказано');
  });
});

describe('pickPhotos', () => {
  it('бере найкращі за номерами, доповнює до 4', () => {
    expect(pickPhotos('/d', ['01.jpg', '02.jpg', '03.jpg', '04.jpg', '05.jpg'], [3, 1, 99])).toEqual([
      '/d/03.jpg', '/d/01.jpg', '/d/02.jpg', '/d/04.jpg', '/d/05.jpg',
    ]);
  });
});

describe('промпт', () => {
  it('підставляє змінні і критерії', () => {
    expect(fillTemplate('a {{x}} {{y}}', { x: '1' })).toBe('a 1 {{y}}');
    const p = buildTextPrompt(
      { source: 'bazos', id: '1', url: 'u', title: 'T', price: 500, priceText: '500 €', location: 'Poprad', date: null, description: 'Opis', photoUrls: [] },
      { from: 600, to: 500 },
    );
    expect(p).toContain('# My apartment requirements');
    expect(p).toContain('price changed from 600 € to 500 €');
    expect(p).not.toMatch(/\{\{\w+\}\}/);
    expect(p).toContain('rent in Poprad');
    expect(p).toContain('- Poprad or within');
  });

  it('підставляє місто в промпт і критерії', () => {
    const p = buildTextPrompt(
      { source: 'bazos', id: '1', url: 'u', title: 'T', price: 500, priceText: '500 €', location: 'Košice', date: null, description: 'Opis', photoUrls: [] },
      undefined,
      'Košice',
    );
    expect(p).toContain('rent in Košice');
    expect(p).toContain('- Košice or within');
    expect(p).not.toContain('Poprad');
    expect(p).not.toMatch(/\{\{\w+\}\}/);
  });
});

describe('enforceMustHave', () => {
  it('невиконана обов\'язкова вимога → no з причиною', () => {
    const r = enforceMustHave({ ...text, must_have: [{ requirement: 'До 5 км', met: false, evidence: '9 км' }, { requirement: 'Ціна', met: true, evidence: '500 €' }] });
    expect(r.verdict).toBe('no');
    expect(r.red_flags[0]).toBe('Не виконано: До 5 км — 9 км');
  });
  it('null (невідомо) і старі записи без must_have не чіпає', () => {
    expect(enforceMustHave({ ...text, must_have: [{ requirement: 'x', met: null, evidence: '' }] }).verdict).toBe('yes');
    expect(enforceMustHave(text).verdict).toBe('yes');
  });
  it('furnished: no → вердикт no, навіть якщо модель не позначила вимогу', () => {
    const r = enforceMustHave({ ...text, extracted: { ...text.extracted, furnished: 'no' } });
    expect(r.verdict).toBe('no');
    expect(r.red_flags[0]).toContain('без меблів');
  });
});

describe('isUnfurnished', () => {
  const withText = (furnished: string | null) => ({ ...text, extracted: { ...text.extracted, furnished } });
  it('без меблів за текстом або за фото', () => {
    expect(isUnfurnished(withText('no'))).toBe(true);
    expect(isUnfurnished(withText(null), { ...photo, furnished: 'no' })).toBe(true);
    expect(isUnfurnished(withText('yes'), { ...photo, furnished: 'no' })).toBe(true);
  });
  it('частково, невідомо і старі оцінки фото без поля — не відмова', () => {
    expect(isUnfurnished(withText('partly'), { ...photo, furnished: 'partly' })).toBe(false);
    expect(isUnfurnished(withText(null), { ...photo, furnished: null })).toBe(false);
    expect(isUnfurnished(withText(null), photo)).toBe(false);
    expect(PhotoResultSchema.safeParse(photo).success).toBe(true);
  });
});


describe('Db', () => {
  const s: ListingSummary = {
    source: 'bazos', id: '42', url: 'u', title: 'T', price: 600, priceText: '600 €', location: 'Poprad', date: null, isTop: false,
  };

  it('нове → touch без змін → зміна ціни повертає в обробку', () => {
    const db = new Db(':memory:');
    expect(db.isEmpty('bazos')).toBe(true);
    db.insertSummary(s, 'new');
    db.setStatus('bazos', '42', 'rejected', { reason: 'дорого' });
    expect(db.touch(s, db.get('bazos', '42')!).priceChanged).toBe(false);
    expect(db.get('bazos', '42')!.status).toBe('rejected');

    const cheaper = { ...s, price: 550, priceText: '550 €' };
    expect(db.touch(cheaper, db.get('bazos', '42')!).priceChanged).toBe(true);
    const r = db.get('bazos', '42')!;
    expect(r).toMatchObject({ status: 'new', price: 550, price_prev: 600, price_changed: 1 });
  });

  it('pending_analysis рахує спроби, unsentMatches віддає matched', () => {
    const db = new Db(':memory:');
    db.insertSummary(s, 'new');
    db.setStatus('bazos', '42', 'pending_analysis', { error: 'ліміт' });
    db.setStatus('bazos', '42', 'pending_analysis', { error: 'ліміт' });
    expect(db.get('bazos', '42')!.attempts).toBe(2);
    db.setStatus('bazos', '42', 'matched');
    expect(db.unsentMatches()).toHaveLength(1);
    db.markNotified('bazos', '42');
    expect(db.unsentMatches()).toHaveLength(0);
  });

  it('місто: isEmpty/unsentMatches/activeMatches не змішують міста', () => {
    const db = new Db(':memory:');
    db.insertSummary(s, 'new');
    db.insertSummary({ ...s, id: '43' }, 'new', 'Košice');
    expect(db.get('bazos', '42')!.city).toBe('Poprad');
    expect(db.get('bazos', '43')!.city).toBe('Košice');
    expect(db.isEmpty('bazos', 'Košice')).toBe(false);
    expect(db.isEmpty('bazos', 'Bratislava')).toBe(true);
    for (const id of ['42', '43']) {
      db.setStatus('bazos', id, 'matched');
      db.saveTextResult('bazos', id, {});
      db.savePhotoResult('bazos', id, {});
    }
    expect(db.unsentMatches().map((r) => r.id)).toEqual(['42']);
    expect(db.unsentMatches('Košice').map((r) => r.id)).toEqual(['43']);
    expect(db.activeMatches('2000-01-01').map((r) => r.id)).toEqual(['42']);
    expect(db.activeMatches('2000-01-01', 'Košice').map((r) => r.id)).toEqual(['43']);
  });

  it('місто: статистика запусків (heartbeat) не змішує міста', () => {
    const db = new Db(':memory:');
    db.finishRun(db.startRun(), { seen: 160, newCount: 2, matched: 1 });
    db.finishRun(db.startRun('Košice'), { seen: 211, newCount: 191, matched: 23 });
    expect(db.runStatsSince('2000-01-01')).toMatchObject({ runs: 1, seen: 160, new_count: 2, matched: 1 });
    expect(db.runStatsSince('2000-01-01', 'Košice')).toMatchObject({ runs: 1, seen: 211 });
  });

  it('стара БД без колонки city отримує її з Poprad', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'rent-db-')), 'rent.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE listings (source TEXT NOT NULL, id TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL,
      price REAL, price_text TEXT NOT NULL DEFAULT '', price_prev REAL, price_changed INTEGER NOT NULL DEFAULT 0,
      location TEXT NOT NULL DEFAULT '', posted_date TEXT, raw_text TEXT, photos_json TEXT, first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL, status TEXT NOT NULL, reject_reason TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      text_result_json TEXT, photo_result_json TEXT, notified_at TEXT, PRIMARY KEY (source, id));
      INSERT INTO listings (source, id, url, title, first_seen, last_seen, status) VALUES ('bazos', '1', 'u', 'T', 'x', 'x', 'notified');`);
    old.close();
    const db = new Db(path);
    expect(db.get('bazos', '1')!.city).toBe('Poprad');
    expect(db.get('bazos', '1')!.photo_retry).toBe(0);
    db.close();
    new Db(path).close(); // повторне відкриття не падає
  });
});

describe('топ', () => {
  const item = (id: string, textScore: number, photoScore: number, fitScore?: number) => ({
    row: { ...row, id, url: `https://x/${id}` },
    text: { ...text, score: textScore, fit_score: fitScore },
    photo: { ...photo, score: photoScore },
  });

  it('сортує за fit_score + фото, а без fit_score бере звичайну оцінку', () => {
    const top = rankTop([item('a', 9, 5, 4), item('b', 6, 8, 8), item('c', 7, 7), item('d', 5, 5)], 3);
    expect(top.map((t) => t.row.id)).toEqual(['b', 'c', 'd']);
  });

  it('посудомийка і підлогове дають по +2: перебивають різницю в 1 бал, але не явно кращу', () => {
    const dw = (i: ReturnType<typeof item>) => ({ ...i, text: { ...i.text, extracted: { ...i.text.extracted, dishwasher: true } } });
    const fh = (i: ReturnType<typeof item>) => ({ ...i, text: { ...i.text, extracted: { ...i.text.extracted, floor_heating: true } } });
    expect(rankTop([item('a', 8, 8), dw(item('b', 8, 7))], 2).map((t) => t.row.id)).toEqual(['b', 'a']); // 17 > 16
    expect(rankTop([item('a', 8, 8), dw(item('b', 7, 7))], 2).map((t) => t.row.id)).toEqual(['a', 'b']); // 16 = 14+2 — нічия, далі кращі фото
    expect(rankTop([item('a', 9, 9), dw(item('b', 8, 7))], 2).map((t) => t.row.id)).toEqual(['a', 'b']); // 18 > 17
    expect(rankTop([item('a', 9, 9), fh(dw(item('b', 8, 7)))], 2).map((t) => t.row.id)).toEqual(['b', 'a']); // 19 > 18
  });

  it('форматує список: посилання в заголовку, ціна, значки, NEW', () => {
    const msg = formatTop(rankTop([item('a', 7, 7), item('b', 6, 8, 8)], 7), new Set(['bazos:a']));
    expect(formatTop([item('a', 7, 7)]).split('\n\n')[1]).not.toContain('NEW');
    expect(msg).toMatch(/^🏆 <b>Топ-2 зараз<\/b>/);
    expect(msg).toContain('1. <b>NEW</b> <a href="https://x/b">2-кімн. · 50 м² · Starý Juh</a> · bazos\n      <b>690 €</b> 🔻 було 600 € · 🛋 повністю · ⭐ 8/8');
    expect(msg).toContain('2. <a href="https://x/a">2-кімн. · 50 м² · Starý Juh</a> · bazos\n');
    expect(formatTop([])).toBe('');
  });

  it('екранує HTML', () => {
    const t = { ...text, extracted: { ...text.extracted, district_or_street: 'A <b> & B' } };
    expect(formatTop([{ row, text: t, photo }])).toContain('A &lt;b&gt; &amp; B');
  });
});

describe('дата розміщення в підписі', () => {
  it('другим рядком блоку фактів, без пробілу з bazos', () => {
    const c = buildCaption({ ...row, posted_date: '16.10. 2026' } as ListingRow, text, photo);
    expect(c).toContain('Starý Juh\n🗓 На сайті з 16.10.2026\n💶');
  });
  it('без дати рядка немає', () => {
    expect(buildCaption({ ...row, posted_date: null } as ListingRow, text, photo)).not.toContain('На сайті з');
  });
});

describe('syncGone (звірка --sync)', () => {
  const rows = ['gone', 'alive', 'unknown', 'throws'].map((id) => ({ ...row, id, status: 'notified' }) as ListingRow);
  const isAlive = async (r: ListingRow) => {
    if (r.id === 'throws') throw new Error('мережа');
    return r.id === 'gone' ? false : r.id === 'alive' ? true : null;
  };
  it('видаляє лише ті, чия сторінка точно не відкривається', async () => {
    const removed: string[] = [];
    const r = await syncGone(rows, { isAlive, remove: (x) => removed.push(x.id) });
    expect(r).toEqual({ checked: 4, removed: 1, alive: 1, unknown: 2 });
    expect(removed).toEqual(['gone']);
    expect(syncLine(r)).toBe('🧹 Звірка: поза пошуком 4 · видалено 1 · ще живі 1 · не перевірено 2');
  });
  it('у dry-run нічого не видаляє', async () => {
    const removed: string[] = [];
    const r = await syncGone(rows, { isAlive, remove: (x) => removed.push(x.id), dryRun: true });
    expect(r.removed).toBe(1);
    expect(removed).toEqual([]);
  });
});

describe('дублікати між сайтами', () => {
  const body = [
    'Ponúkam Vám NA PRENÁJOM zariadený 2 izbový byt s balkónom (50 + 4m2) v Poprade na ulici Podjavorinskej.',
    'Byt je po kompletnej rekonštrukcii, rok 2024/25, podlažie 3.p/8, k bytu prislúcha pivnica, voľný ihneď.',
    'Nájomné 350,- EUR/mesiac, energie 250,- EUR/mesiac, depozit 1200,- EUR. Zmluva minimálne na 1 rok.',
  ];
  const bazosText = `${body.join('\n\n')}\n\nViac info: Predajca 0900 000 000, predajca@example.com`;
  const nehnText = `Parametre:\n- Typ: 2 izbový byt na prenájom\n- Cena: 600 €/mes.\n- Plocha: 54 m²\n\n${body.join('\n')}\nViac info: Predajca [kontakt skrytý], [kontakt skrytý]`;
  const twin = (over: Partial<ListingRow> = {}): ListingRow => ({
    ...row, source: 'bazos', id: '197391295', price: 600, raw_text: bazosText, status: 'notified', reject_reason: null,
    text_result_json: JSON.stringify(text), photo_result_json: JSON.stringify(photo), ...over,
  });
  const listing = { source: 'nehnutelnosti', price: 600 as number | null, description: nehnText };

  it('той самий текст (пробіли, контакти, блок параметрів не рахуються) і та сама ціна — дублікат', () => {
    expect(textFingerprint(nehnText)).toBe(textFingerprint(bazosText));
    expect(textFingerprint(nehnText).length).toBeGreaterThanOrEqual(MIN_FINGERPRINT);
    expect(findTwin(listing, [twin()])?.id).toBe('197391295');
  });

  it('будь-який сумнів — не дублікат', () => {
    expect(findTwin({ ...listing, price: 620 }, [twin()])).toBeNull(); // інша ціна
    expect(findTwin({ ...listing, price: null }, [twin({ price: null })])).toBeNull(); // ціни немає
    expect(findTwin(listing, [twin({ raw_text: bazosText.replace('podlažie 3.p/8', 'podlažie 5.p/8') })])).toBeNull(); // інший поверх
    expect(findTwin(listing, [twin({ source: 'nehnutelnosti' })])).toBeNull(); // той самий сайт
    expect(findTwin(listing, [twin({ raw_text: null })])).toBeNull();
    // короткий текст може збігтися в різних квартир
    const shortText = 'Prenajmem 2-izbový byt v Poprade. Volať 0900 000 000.';
    expect(findTwin({ ...listing, description: shortText }, [twin({ raw_text: shortText })])).toBeNull();
  });

  it('один сайт додає до того самого тексту своє (таблиця параметрів, контакт) — дублікат', () => {
    const table = 'Typ: Byt\nUlica: Podjavorinskej\nZÁKLADNÉ ÚDAJE\nVlastníctvo: osobné\nÚžitková plocha: 54 m²\n\n';
    expect(findTwin(listing, [twin({ raw_text: table + bazosText })])?.id).toBe('197391295');
    // довший текст може бути й у нового оголошення; HTML-сутності — не слова
    expect(findTwin({ ...listing, description: `${nehnText} &gt; Viac na našom webe` }, [twin()])?.id).toBe('197391295');
  });

  it('у коротшому тексті є своє слово чи число, інша площа або інший порядок — не дублікат', () => {
    const table = 'Typ: Byt\nVlastníctvo: osobné\n\n';
    const not = (raw_text: string, description = nehnText) => expect(findTwin({ ...listing, description }, [twin({ raw_text })])).toBeNull();
    not(table + bazosText.replace('podlažie 3.p/8', 'podlažie 5.p/8'));
    not(table + bazosText.replace('s balkónom', 's loggiou'));
    not(table + body.join(' ').split(' ').reverse().join(' '));
    // однаковий текст у різних квартир одного будинку: відрізняється лише площа в параметрах
    not(nehnText.replace('Plocha: 54', 'Úžitková plocha: 71'));
  });

  it('кілька двійників: перевага тому, що підійшов, далі — відхиленому за фото', () => {
    const photoNo = twin({ id: 'p', status: 'rejected', reject_reason: 'фото 3/10 < 5: темно' });
    const textNo = twin({ id: 't', status: 'rejected', reject_reason: 'текст: немає меблів' });
    expect(findTwin(listing, [textNo, photoNo, twin()])?.id).toBe('197391295');
    expect(findTwin(listing, [textNo, photoNo])?.id).toBe('p');
    expect(findTwin(listing, [textNo])?.id).toBe('t');
  });

  it('доля дубліката залежить від вердикту двійника', () => {
    expect(twinOutcome(twin({ status: 'notified' }))).toBe('matched');
    expect(twinOutcome(twin({ status: 'matched' }))).toBe('matched');
    expect(twinOutcome(twin({ status: 'rejected', reject_reason: 'текст: немає меблів' }))).toBe('rejected');
    // фото на іншому сайті можуть бути інші — аналізуємо самі
    expect(twinOutcome(twin({ status: 'rejected', reject_reason: 'фото 3/10 < 5: темно' }))).toBeNull();
    expect(twinOutcome(twin({ status: 'rejected', reject_reason: 'немає фото' }))).toBeNull();
    expect(twinOutcome(twin({ status: 'pending_analysis' }))).toBeNull();
    expect(twinOutcome(twin({ status: 'skipped_initial', text_result_json: null }))).toBeNull();
  });

  it('примітка про дублікат відрізняється від звичайної причини відмови', () => {
    const note = duplicateNote({ source: 'bazos', id: '197391295' });
    expect(note).toBe('дублікат bazos:197391295');
    expect(isDuplicateNote(note)).toBe(true);
    expect(isDuplicateNote(`текст: ${note} — немає меблів`)).toBe(true);
    expect(isDuplicateNote('текст: схоже на дублікат іншого оголошення')).toBe(false);
    expect(isDuplicateNote(null)).toBe(false);
  });

  it('БД: кандидати — інше джерело, те саме місто й ціна, з вердиктом; підхожий дублікат стає notified з оцінками двійника', () => {
    const db = new Db(':memory:');
    const s = (source: string, id: string, price: number): ListingSummary => ({
      source, id, url: `https://x/${id}`, title: 't', price, priceText: `${price} €`, location: '', date: null, isTop: false,
    });
    const add = (sm: ListingSummary, status: 'new' | 'notified' | 'rejected', rawText: string | null = bazosText) => {
      db.insertSummary(sm, 'new', 'Poprad');
      if (rawText !== null) db.saveDetails({ ...sm, description: rawText, photoUrls: [] });
      db.saveTextResult(sm.source, sm.id, text);
      db.savePhotoResult(sm.source, sm.id, photo);
      db.setStatus(sm.source, sm.id, status);
    };
    add(s('bazos', 'a', 600), 'notified');
    add(s('bazos', 'b', 600), 'new'); // ще без вердикту
    add(s('bazos', 'c', 650), 'notified'); // інша ціна
    add(s('nehnutelnosti', 'd', 600), 'notified'); // те саме джерело
    db.insertSummary(s('nehnutelnosti', 'n', 600), 'new', 'Poprad');
    const candidates = db.twinCandidates('nehnutelnosti', 'Poprad', 600);
    expect(candidates.map((c) => c.id)).toEqual(['a']);
    expect(db.twinCandidates('nehnutelnosti', 'Košice', 600)).toEqual([]);

    db.markDuplicateMatch('nehnutelnosti', 'n', candidates[0], duplicateNote(candidates[0]));
    const n = db.get('nehnutelnosti', 'n')!;
    expect(n.status).toBe('notified');
    expect(n.reject_reason).toBe('дублікат bazos:a');
    expect(n.text_result_json).toBe(candidates[0].text_result_json);
    expect(n.photo_result_json).toBe(candidates[0].photo_result_json);
    expect(db.unsentMatches('Poprad')).toEqual([]); // окремо не надсилається
    expect(db.activeMatches('2000-01-01', 'Poprad').map((r) => r.id)).toContain('n'); // але є серед кандидатів у топ
    db.close();
  });
});

describe('спільний топ', () => {
  it('сайт — у рядку кожної квартири, а не в заголовку', () => {
    const msg = formatTop([{ row, text, photo }, { row: { ...row, source: 'nehnutelnosti' }, text, photo }], undefined, { city: 'Košice' });
    expect(msg).toMatch(/^🏆 <b>Топ-2 зараз · Košice<\/b> \(за вимогами і фото, без ціни\)\n<i>/);
    expect(msg).toMatch(/1\. .*<\/a> · bazos\n/);
    expect(msg).toMatch(/2\. .*<\/a> · nehnutelnosti\n/);
  });
  it('задовгий топ ділиться між квартирами, нічого не губиться', () => {
    const msg = Array.from({ length: 12 }, (_, i) => `${i} ${'x'.repeat(500)}`).join('\n\n');
    const parts = splitMessage(msg);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(fitsMessage)).toBe(true);
    expect(parts.join('\n\n')).toBe(msg);
    expect(splitMessage('')).toEqual([]);
  });
});

describe('щодобова автозвірка (syncDue)', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const last = (at: unknown) => JSON.stringify({ at, checked: 1, removed: 0, alive: 1, unknown: 0 });
  it('звірки ще не було або запис зіпсований — пора', () => {
    expect(syncDue(undefined, now)).toBe(true);
    expect(syncDue('', now)).toBe(true);
    expect(syncDue('не json', now)).toBe(true);
    expect(syncDue('null', now)).toBe(true);
    expect(syncDue(JSON.stringify({ checked: 3 }), now)).toBe(true);
    expect(syncDue(last('вчора'), now)).toBe(true);
  });
  it('менше доби тому — ні, доба і більше — так', () => {
    expect(AUTO_SYNC_INTERVAL_MS).toBe(24 * 3600_000);
    expect(syncDue(last('2026-12-06T12:00:01Z'), now)).toBe(false);
    expect(syncDue(last('2026-12-07T11:00:00Z'), now)).toBe(false);
    expect(syncDue(last('2026-12-06T12:00:00Z'), now)).toBe(true);
    expect(syncDue(last('2026-12-01T00:00:00Z'), now)).toBe(true);
  });
});

describe('зарезервовані (баг 7)', () => {
  const reserved = { ...text, extracted: { ...text.extracted, reserved: true } };
  it('старі записи без поля валідні й без позначки', () => {
    expect(TextResultSchema.safeParse(text).success).toBe(true);
    expect(buildCaption(row, text, photo)).not.toContain('🔒');
    expect(formatTop([{ row, text, photo }]).split('\n\n')[1]).not.toContain('🔒');
  });
  it('поле reserved доживає до результату схеми і не змінює вердикт', () => {
    const parsed = TextResultSchema.parse(reserved);
    expect(parsed.extracted.reserved).toBe(true);
    expect(enforceMustHave(parsed).verdict).toBe('yes');
  });
  it('позначка в підписі (навіть за довгих текстів) і в топі', () => {
    const long = { ...reserved, summary_uk: 'x'.repeat(900), reasons: Array(5).fill('y'.repeat(300)) };
    const c = buildCaption(row, long, photo);
    expect(c).toContain('🔒 зарезервовано');
    expect(c.length).toBeLessThanOrEqual(1024);
    expect(formatTop([{ row, text: reserved, photo }]).split('\n\n')[1]).toContain('🔒 зарезервовано');
  });
  it('у топі нижче за всі вільні, навіть зі значно вищим балом', () => {
    const best = { row: { ...row, id: 'r' }, text: { ...reserved, score: 10 }, photo: { ...photo, score: 10 } };
    const worst = { row: { ...row, id: 'w' }, text: { ...text, score: 3 }, photo: { ...photo, score: 5 } };
    expect(rankTop([best, worst], 2).map((t) => t.row.id)).toEqual(['w', 'r']);
    expect(rankTop([best, worst], 1).map((t) => t.row.id)).toEqual(['w']);
  });
  it('промпт просить поле reserved', () => {
    const p = buildTextPrompt({ source: 'bazos', id: '1', url: 'u', title: 'T', price: 1, priceText: '1 €', location: '', date: null, description: 'O', photoUrls: [] });
    expect(p).toContain('"reserved": boolean | null');
  });
});

describe('заїзд, застава й історія цін у повідомленнях', () => {
  const day = 86_400_000;
  const at = (d: number) => new Date(Date.UTC(2026, 11, 1) + d * day).toISOString();
  it('дата заїзду — в одному форматі, минула й сьогоднішня — «одразу», решта — словами моделі', () => {
    const show = (v: unknown) => moveIn(v, 30, new Date(2026, 11, 31, 23, 30));
    expect(['2027-01-11', '20.1.2027', '1. 2. 2027', 'з 15.01.2027'].map(show)).toEqual(['11.01.2027', '20.01.2027', '01.02.2027', '15.01.2027']);
    expect(['2026-09-05', '1.12.2026', '31.12.2026', 'з 30.09.2026'].map(show)).toEqual(Array(4).fill('одразу'));
    for (const v of ['січень 2027', '2027-01', '1.12', 'до 6.1.2027', '1.3.2027, за домовленістю']) expect(show(v)).toBe(v);
    expect(show(null)).toBeNull();
  });
  it('підпис і топ показують заїзд, термін і заставу', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 20) });
    try {
      expect(buildCaption(row, text, photo)).toContain('📅 Заїзд: 01.12.2026 · термін: не вказано');
      expect(formatTop([{ row, text, photo }])).toContain('📅 01.12.2026 · 💰 застава 1100 €');
    } finally {
      vi.useRealTimers();
    }
    const none = { ...text, extracted: { ...text.extracted, available_from: null, deposit_eur: null } };
    expect(formatTop([{ row, text: none, photo }])).toContain('📅 заїзд ? · 💰 застава ?');
  });
  it('історія: останні 4 ціни й період; 🔻 лише якщо подешевшало', () => {
    const h = [800, 750, 700, 650, 600].map((price, i) => ({ price, at: at(i * 7) }));
    expect(priceTrail(h)).toBe('🔻 Ціна: … → 750 → 700 → 650 → 600 € за 21 дн.');
    expect(priceTrail([{ price: 600, at: at(0) }, { price: 650, at: at(0) }])).toBe('🔺 Ціна: 600 → 650 €');
    expect(priceTrail(h.slice(0, 1))).toBeNull();
    const c = buildCaption(row, text, photo, h);
    expect(c).toContain('→ 600 € за 21 дн.');
    expect(c.match(/🔻/g)).toHaveLength(1);
  });
  it('усе разом із довгими значеннями — у межах 1024', () => {
    const ex = { ...text.extracted, reserved: true, heating: 'x'.repeat(80), parking: 'x'.repeat(80), pets: 'x'.repeat(80),
      available_from: 'x'.repeat(80), min_term: 'x'.repeat(80), district_or_street: 'x'.repeat(90), furnished: 'x'.repeat(80) };
    const h = [800, 750, 700, 650, 600].map((price, i) => ({ price, at: at(i * 7) }));
    const c = buildCaption(row, { ...text, extracted: ex, summary_uk: 'y'.repeat(900) }, photo, h);
    expect(c.length).toBeLessThanOrEqual(1024);
    for (const part of ['🔒', '📅', '💰', '→ 600 €', row.url]) expect(c).toContain(part);
  });
});

describe('фото, згенеровані ШІ', () => {
  const ai = (v: 'yes' | 'maybe' | 'no' | null) => ({ ...photo, ai_photos: v });
  it('помітний рядок у підписі й значок у топі; звичайні та старі оцінки — без нього', () => {
    expect(buildCaption(row, text, ai('yes'))).toContain('🤖 Фото: схоже, згенеровані або домальовані ШІ');
    expect(buildCaption(row, text, ai('maybe'))).toContain('🤖 Фото: можливо, оброблені ШІ');
    expect(formatTop([{ row, text, photo: ai('yes') }])).toContain('🤖 фото ШІ');
    expect(formatTop([{ row, text, photo: ai('maybe') }])).toContain('🤖 фото ШІ?');
    for (const p of [ai('no'), ai(null), photo]) {
      expect(buildCaption(row, text, p)).not.toContain('🤖');
      expect(formatTop([{ row, text, photo: p }])).not.toContain('🤖');
    }
  });
  it('старі записи валідні; саме по собі це не відмова', () => {
    expect(PhotoResultSchema.safeParse(photo).success).toBe(true);
    expect(PhotoResultSchema.parse(ai('yes')).ai_photos).toBe('yes');
    expect(isUnfurnished(text, ai('yes'))).toBe(false);
  });
});
