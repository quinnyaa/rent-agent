import type { Db, VoteRow } from './db.ts';
import { sources } from './sources/index.ts';
import { parseVote, voteKeyboard } from './telegram.ts';

/**
 * Оцінки 👍/👎 з кнопок під оголошеннями. Telegram тримає натискання лише 24 години, тож їх забирає не тільки прогін,
 * а й плагін SwiftBar щохвилини (src/feedback-cli.ts). Оцінки лише зберігаються — нічого не відсіюють.
 */
export type TelegramApi = (method: string, body: Record<string, unknown>) => Promise<unknown>;

interface Entity {
  type: string;
  url?: string;
}

interface Update {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    from?: { is_bot?: boolean };
    text?: string;
    caption?: string;
    entities?: Entity[];
    caption_entities?: Entity[];
  };
  callback_query?: {
    id: string;
    from: { id: number };
    data?: string;
    message?: { message_id: number; chat: { id: number } };
  };
}

export const telegramApi = (token: string): TelegramApi => async (method, body) => {
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Telegram ${method}: ${(err as Error).message}`);
  }
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
  if (!json.ok) throw new Error(`Telegram ${method}: ${res.status} ${json.description ?? ''}`);
  return json.result;
};

const chatMeta = (envId: string) => `telegram:chat:${envId}`;
/** Чинний ID чату: TELEGRAM_CHAT_ID або новий, якщо Telegram перетворив цю групу на супергрупу. */
export const currentChatId = (db: Db, envId: string): string => db.getMeta(chatMeta(envId)) || envId;
export const rememberChatId = (db: Db, envId: string, newId: string) => db.setMeta(chatMeta(envId), newId);

/** Більше посилань з одного повідомлення не беремо: кожне нове — два виклики Claude. */
const MAX_LINKS = 10;

/** Посилання з повідомлення: оголошення відомих сайтів і чи було серед них щось інше. */
export function extractLinks(message: NonNullable<Update['message']>): { links: { source: string; id: string; url: string }[]; unknown: boolean } {
  const text = message.text ?? message.caption ?? '';
  const raw = [
    // Адреси наших сайтів — і без https://, як їх часто копіюють
    ...(text.match(/https?:\/\/[^\s<>"]+|(?:[\w-]+\.)?(?:bazos|nehnutelnosti|zoznamrealit)\.sk\/[^\s<>"]+/gi) ?? []),
    ...[...(message.entities ?? []), ...(message.caption_entities ?? [])].flatMap((e) => (e.type === 'text_link' && e.url ? [e.url] : [])),
  ];
  const found = new Map<string, { source: string; id: string; url: string }>();
  let unknown = false;
  for (const r of raw) {
    const href = r.replace(/[).,;!?»]+$/, '');
    const url = URL.parse(/^https?:/i.test(href) ? href : `https://${href}`);
    const hit = url && sources.flatMap((s) => {
      const link = s.parseLink(url);
      return link ? [{ source: s.name, ...link }] : [];
    })[0];
    if (hit) found.set(`${hit.source}:${hit.id}`, hit);
    else unknown = true;
  }
  return { links: [...found.values()].slice(0, MAX_LINKS), unknown };
}

const UNKNOWN_LINK = `🤷 Це не схоже на оголошення з сайтів, які я вмію читати: reality.bazos.sk, nehnutelnosti.sk, zoznamrealit.sk`;

/**
 * Забирає всі нові натискання й посилання на оголошення (у чергу link_requests, обробляє їх links.ts);
 * повертає, скільки оцінок збережено. Викликати під data/feedback.lock (два getUpdates → 409). */
export async function collectFeedback(api: TelegramApi, db: Db, chatId: string): Promise<number> {
  let saved = 0;
  for (;;) {
    const offset = Number(db.getMeta('telegram:offset') ?? 0);
    const updates = (await api('getUpdates', { offset, limit: 100, timeout: 0, allowed_updates: ['callback_query', 'message'] })) as Update[];
    if (updates.length === 0) return saved;
    const accepted: { queryId: string; messageId: number; key: string }[] = [];
    const seen: number[] = [];
    const unknownIn: number[] = [];
    for (const { callback_query: q, message } of updates) {
      if (message && String(message.chat.id) === chatId && !message.from?.is_bot) {
        const { links, unknown } = extractLinks(message);
        for (const l of links) db.addLink(l.source, l.id, l.url, message.message_id);
        if (links.length) seen.push(message.message_id);
        else if (unknown) unknownIn.push(message.message_id);
      }
      const vote = parseVote(q?.data);
      // Лише кнопки з нашого чату
      if (!q?.message || !vote || String(q.message.chat.id) !== chatId) continue;
      db.saveVote(vote.source, vote.id, q.from.id, vote.vote);
      accepted.push({ queryId: q.id, messageId: q.message.message_id, key: `${vote.source}:${vote.id}` });
    }
    // Спершу оцінки й посилання в БД, потім offset: обірветься посередині — Telegram віддасть те саме ще раз
    db.setMeta('telegram:offset', String(updates.at(-1)!.update_id + 1));
    saved += accepted.length;
    // 👀 — посилання прийнято: сама перевірка триває хвилину-дві, а під час прогону й довше
    for (const id of seen) {
      await api('setMessageReaction', { chat_id: chatId, message_id: id, reaction: [{ type: 'emoji', emoji: '👀' }] }).catch(() => undefined);
    }
    for (const id of unknownIn) {
      await api('sendMessage', { chat_id: chatId, text: UNKNOWN_LINK, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: id, allow_sending_without_reply: true } })
        .catch(() => undefined);
    }
    for (const { queryId, messageId, key } of accepted) {
      const [source, id] = key.split(':');
      // Підтвердження необов'язкове: запізніле Telegram відхиляє, а незмінену клавіатуру не приймає
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Оцінку збережено' }).catch(() => undefined);
      await api('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: voteKeyboard(key, db.voteCounts(source, id)) })
        .catch(() => undefined);
    }
  }
}

/** Приклади йдуть у промпт, лише коли оцінок стільки й обох видів: на кількох легко зробити хибний висновок. */
export const TASTE_MIN_TOTAL = 20;
export const TASTE_MIN_EACH = 5;
const TASTE_EXAMPLES = 8;
const FACTS = {
  rooms: 'rooms', area_m2: 'm²', district_or_street: 'district', floor: 'floor', elevator: 'elevator', furnished: 'furnished', parking: 'parking',
  balcony: 'balcony', air_conditioning: 'air conditioning', heating: 'heating', dishwasher: 'dishwasher', total_monthly_eur: 'total €/month', deposit_eur: 'deposit €',
};

/** «Košice, 740 €, photos 9/10, rooms 2, floor 2» — лише відомі факти; заголовка продавця тут немає навмисно. */
function factsLine(v: VoteRow): string {
  const facts = (v.facts ? JSON.parse(v.facts) : {}) as Record<string, unknown>;
  const known = Object.entries(FACTS).flatMap(([key, label]) => {
    const value = facts[key];
    return value === null || value === undefined || value === '' ? [] : [`${label} ${String(value).replace(/\s+/g, ' ').slice(0, 40)}`];
  });
  return [v.city, v.price !== null ? `${v.price} €` : null, v.photo_score !== null ? `photos ${v.photo_score}/10` : null, ...known].filter(Boolean).join(', ');
}

/** Оцінки по квартирах, найновіші першими: кілька людей в групі — одна спільна оцінка, протилежні взаємно знищуються. */
export function voteTotals(votes: VoteRow[]) {
  const byListing = new Map<string, { row: VoteRow; sum: number }>();
  for (const row of [...votes].sort((a, b) => b.at.localeCompare(a.at))) {
    const key = `${row.source}:${row.id}`;
    const entry = byListing.get(key) ?? { row, sum: 0 };
    entry.sum += row.vote;
    byListing.set(key, entry);
  }
  const pick = (sign: number) => [...byListing.values()].filter((e) => Math.sign(e.sum) === sign).map((e) => e.row);
  const [liked, disliked] = [pick(1), pick(-1)];
  return { liked, disliked, up: liked.length, down: disliked.length };
}

/** Приклади для prompts/taste.md; '' — оцінок ще замало. */
export function tasteExamples(votes: VoteRow[]): string {
  const { liked, disliked, up, down } = voteTotals(votes);
  if (up + down < TASTE_MIN_TOTAL || Math.min(up, down) < TASTE_MIN_EACH) return '';
  const lines = (rows: VoteRow[], what: string) => rows.slice(0, TASTE_EXAMPLES).map((v) => `- ${what}: ${factsLine(v)}`);
  return [...lines(liked, 'liked'), ...lines(disliked, 'disliked')].join('\n');
}

/** Рядок у підсумок, що час уточнити criteria.md: на порозі й далі кожні TASTE_MIN_TOTAL оцінок. Самі критерії не змінюються. */
export function tasteReminder(votes: VoteRow[], remindedAt: number): { total: number; line: string } | null {
  const { up, down } = voteTotals(votes);
  const total = up + down;
  if (!tasteExamples(votes) || total < remindedAt + TASTE_MIN_TOTAL) return null;
  return { total, line: `🧠 оцінок уже досить (👍 ${up} · 👎 ${down}) — час уточнити критерії: попросіть Claude Code порівняти їх` };
}

/** Текстовий звіт для `npm run feedback`: що сподобалось і що ні — за ним уточнюють criteria.md. */
export function feedbackReport(votes: VoteRow[]): string {
  if (votes.length === 0) return 'Оцінок ще немає.';
  const group = (title: string, vote: 1 | -1) => {
    const own = votes.filter((v) => v.vote === vote);
    const lines = own.map((v) =>
      [`- ${v.title}${v.price !== null ? ` · ${v.price} €` : ''} · текст ${v.text_score ?? '?'}/10, фото ${v.photo_score ?? '?'}/10`, v.facts && `  ${factsLine(v)}`, v.summary && `  ${v.summary}`, `  ${v.url}`]
        .filter(Boolean).join('\n'),
    );
    return `${title}: ${own.length}\n${lines.join('\n')}`;
  };
  return `${group('👍 Подобається', 1)}\n\n${group('👎 Не те', -1)}`;
}
