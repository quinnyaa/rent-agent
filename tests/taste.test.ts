import { describe, expect, it } from 'vitest';
import { buildTextPrompt } from '../src/analyze/index.ts';
import { Db, type VoteRow } from '../src/db.ts';
import { feedbackReport, TASTE_MIN_EACH, TASTE_MIN_TOTAL, tasteExamples, tasteReminder, voteTotals } from '../src/feedback.ts';

const vote = (id: string, v: 1 | -1, over: Partial<VoteRow> = {}): VoteRow => ({
  source: 'bazos', id, user_id: 7, vote: v, at: `2026-12-${String(10 + (Number(id) % 20)).padStart(2, '0')}`, city: 'Košice', title: `НАЗВА ${id}`,
  url: `https://x/${id}`, price: 600, text_score: 8, photo_score: 7, summary: 's',
  facts: JSON.stringify({ rooms: 2, area_m2: 50, floor: '3/8', parking: 'гараж', furnished: 'yes', district_or_street: 'Terasa', heating: null }), ...over,
});
const many = (likes: number, dislikes: number) => [
  ...Array.from({ length: likes }, (_, i) => vote(String(i + 1), 1)),
  ...Array.from({ length: dislikes }, (_, i) => vote(String(100 + i), -1)),
];
const listing = { source: 'bazos', id: '1', url: 'u', title: 'T', price: 1, priceText: '1 €', location: '', date: null, description: 'O', photoUrls: [] };

describe('оцінки в аналізі: лише коли їх багато', () => {
  it('до порога прикладів немає, промпт не змінюється', () => {
    expect(tasteExamples([])).toBe('');
    expect(tasteExamples(many(TASTE_MIN_TOTAL - TASTE_MIN_EACH - 1, TASTE_MIN_EACH))).toBe('');
    expect(tasteExamples(many(TASTE_MIN_TOTAL, TASTE_MIN_EACH - 1))).toBe(''); // самі лайки нічого не пояснюють
    expect(buildTextPrompt(listing, undefined, 'Košice', '')).toBe(buildTextPrompt(listing, undefined, 'Košice'));
    expect(buildTextPrompt(listing)).not.toMatch(/\{\{\w+\}\}|past ratings/);
  });
  it('від порога — факти з обох груп, без заголовків оголошень, і застереження про вердикт', () => {
    const t = tasteExamples(many(15, 5));
    expect(t.match(/^- liked:/gm)).toHaveLength(8);
    expect(t.match(/^- disliked:/gm)).toHaveLength(5);
    expect(t).toContain('rooms 2');
    expect(t).toContain('floor 3/8');
    expect(t).not.toContain('НАЗВА'); // текст продавця в промпт не потрапляє
    expect(t).not.toContain('heating');
    const p = buildTextPrompt(listing, undefined, 'Košice', t);
    expect(p).toContain('- liked:');
    expect(p).toMatch(/never change `must_have` or `verdict`/);
  });
  it('двоє оцінили одну квартиру: однаково — одна оцінка, протилежно — не враховується', () => {
    expect(voteTotals([vote('1', 1), vote('1', 1, { user_id: 8 }), vote('2', 1), vote('2', -1, { user_id: 8 })])).toMatchObject({ up: 1, down: 0 });
  });
  it('нагадування уточнити критерії: на порозі й далі кожні 20 оцінок', () => {
    expect(tasteReminder(many(10, 4), 0)).toBeNull();
    expect(tasteReminder(many(15, 5), 0)).toMatchObject({ total: 20, line: expect.stringContaining('👍 15 · 👎 5') });
    expect(tasteReminder(many(16, 5), 20)).toBeNull();
    expect(tasteReminder(many(30, 10), 20)).toMatchObject({ total: 40 });
  });
  it('факти зберігаються разом з оцінкою, переживають видалення й потрапляють у звіт', () => {
    const db = new Db(':memory:');
    db.insertSummary({ source: 'bazos', id: '1', url: 'u', title: 'T', price: 600, priceText: '600 €', location: '', date: null, isTop: false }, 'new');
    db.saveTextResult('bazos', '1', { score: 8, extracted: { floor: '3/8', parking: 'гараж' } });
    db.saveVote('bazos', '1', 7, -1);
    db.remove('bazos', '1');
    expect(JSON.parse(db.votes()[0].facts!)).toEqual({ floor: '3/8', parking: 'гараж' });
    expect(feedbackReport(db.votes())).toContain('floor 3/8');
  });
});
