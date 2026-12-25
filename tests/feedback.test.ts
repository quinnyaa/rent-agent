import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../src/db.ts';
import { collectFeedback, feedbackReport, type TelegramApi } from '../src/feedback.ts';
import { TelegramNotifier, voteKeyboard } from '../src/telegram.ts';

const press = (update_id: number, data: string, over: Record<string, unknown> = {}) => ({
  update_id,
  callback_query: { id: `q${update_id}`, from: { id: 7 }, data, message: { message_id: 50, chat: { id: -100 } }, ...over },
});
const data = (vote: 0 | 1, key = 'bazos:1') => voteKeyboard(key).inline_keyboard[0][vote].callback_data;

let db: Db;
beforeEach(() => {
  db = new Db(':memory:');
  db.insertSummary({ source: 'bazos', id: '1', url: 'https://x/1', title: 'Byt', price: 600, priceText: '600 €', location: '', date: null, isTop: false }, 'new');
});
afterEach(() => vi.unstubAllGlobals());

/** Фейковий Telegram: віддає оновлення з offset, пам'ятає решту викликів. */
function api(updates: { update_id: number }[], fail: string[] = []) {
  const calls: { method: string; body: Record<string, any> }[] = [];
  const call: TelegramApi = async (method, body) => {
    calls.push({ method, body });
    if (fail.includes(method)) throw new Error('query is too old');
    return method === 'getUpdates' ? updates.filter((u) => u.update_id >= ((body.offset as number) ?? 0)) : true;
  };
  return { call, calls };
}

describe('збір оцінок 👍/👎', () => {
  it('зберігає оцінку зі знімком оголошення, підтверджує й показує на кнопці; вдруге не обробляє', async () => {
    const tg = api([press(10, data(0))]);
    expect(await collectFeedback(tg.call, db, '-100')).toBe(1);
    expect(db.votes()).toMatchObject([{ source: 'bazos', id: '1', vote: 1, title: 'Byt', url: 'https://x/1', price: 600 }]);
    expect(tg.calls.map((c) => c.method)).toEqual(['getUpdates', 'answerCallbackQuery', 'editMessageReplyMarkup', 'getUpdates']);
    expect(tg.calls[2].body.reply_markup.inline_keyboard[0][0].text).toContain('1');
    expect(db.getMeta('telegram:offset')).toBe('11');
    expect(await collectFeedback(tg.call, db, '-100')).toBe(0);
  });
  it('передумав → остання оцінка; інша людина в групі рахується окремо', async () => {
    await collectFeedback(api([press(1, data(0)), press(2, data(1)), press(3, data(1), { from: { id: 8 } })]).call, db, '-100');
    expect(db.votes().map((v) => v.vote)).toEqual([-1, -1]);
    expect(db.voteCounts('bazos', '1')).toEqual({ up: 0, down: 2 });
  });
  it('запізніле підтвердження й незмінена клавіатура — не помилка', async () => {
    const tg = api([press(1, data(0))], ['answerCallbackQuery', 'editMessageReplyMarkup']);
    expect(await collectFeedback(tg.call, db, '-100')).toBe(1);
  });
  it('чужий чат і сміття ігноруються, але чергу не блокують', async () => {
    const other = press(1, data(0), { message: { message_id: 1, chat: { id: 999 } } });
    expect(await collectFeedback(api([other, press(2, 'щось'), press(3, 'v:5:bazos:1')]).call, db, '-100')).toBe(0);
    expect(db.votes()).toEqual([]);
    expect(db.getMeta('telegram:offset')).toBe('4');
  });
  it('оцінка переживає видалення оголошення; звіт показує обидві групи', async () => {
    await collectFeedback(api([press(1, data(1))]).call, db, '-100');
    db.remove('bazos', '1');
    expect(feedbackReport(db.votes())).toContain('👎');
    expect(feedbackReport(db.votes())).toContain('https://x/1');
    expect(feedbackReport([])).toContain('Оцінок ще немає');
  });
  it('callback_data вміщується в 64 байти; задовгий ключ → без кнопок', () => {
    expect(Buffer.byteLength(data(1, 'nehnutelnosti:JufmfeiAC6d'))).toBeLessThanOrEqual(64);
  });
});

describe('кнопки під альбомом', () => {
  const stub = (failButtons: boolean) => {
    const bodies: { method: string; body: any }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const method = url.split('/').pop()!;
      bodies.push({ method, body: init.body instanceof FormData ? init.body : JSON.parse(init.body as string) });
      if (method === 'sendMessage' && failButtons) return Response.json({ ok: false, description: 'bad' }, { status: 400 });
      return Response.json({ ok: true, result: method === 'sendMediaGroup' ? [{ message_id: 42 }] : { message_id: 43 } });
    });
    return bodies;
  };
  it('окреме повідомлення-відповідь на альбом із двома кнопками', async () => {
    const bodies = stub(false);
    await new TelegramNotifier('t', 'c').sendListing('підпис', [], { key: 'bazos:1', label: 'Byt · 600 €' });
    expect(bodies.map((b) => b.method)).toEqual(['sendMediaGroup', 'sendMessage']);
    expect(bodies[1].body).toMatchObject({ reply_parameters: { message_id: 42 }, disable_notification: true });
    expect(bodies[1].body.reply_markup.inline_keyboard[0]).toHaveLength(2);
  });
  it('кнопки йдуть одразу за своїм альбомом, навіть якщо в черзі вже чекають інші', async () => {
    const bodies = stub(false);
    const tg = new TelegramNotifier('t', 'c');
    await Promise.all(['1', '2'].map((id) => tg.sendListing(id, [], { key: `bazos:${id}`, label: id })));
    expect(bodies.map((b) => b.method)).toEqual(['sendMediaGroup', 'sendMessage', 'sendMediaGroup', 'sendMessage']);
    expect(bodies[1].body.text).toBe('1');
  });
  it('збій кнопок не робить оголошення ненадісланим', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub(true);
    await expect(new TelegramNotifier('t', 'c').sendListing('підпис', [], { key: 'bazos:1', label: 'x' })).resolves.toBeUndefined();
  });
});
