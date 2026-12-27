import { runSafe, Menu, MENU_PREFIX, type ButtonPress, type ChatMessage } from './menu.ts';
import { scheduleRunner } from './actions.ts';
import type { Db } from './db.ts';
import { sources } from './sources/index.ts';
import { parseVote, voteKeyboard } from './telegram.ts';
import { resolveChats, type Chats, type TelegramApi } from './telegram-api.ts';

/**
 * Єдиний обробник оновлень Telegram: оцінки 👍/👎, посилання на оголошення, меню й команди. Ним користуються всі, хто може
 * викликати getUpdates: бот (bot.ts), плагін (feedback-cli.ts) і прогін (run.ts) — хто б не зсунув offset, натискання не пропаде.
 * Викликати лише під data/feedback.lock: два getUpdates одночасно → 409.
 */
export interface Update {
  update_id: number;
  message?: ChatMessage;
  callback_query?: ButtonPress;
}

export interface UpdateContext {
  api: TelegramApi;
  db: Db;
  chats: Chats;
  menu: Menu;
  log: (msg: string) => void;
}

/** null — чат не задано. */
export function updateContext(api: TelegramApi, db: Db, o: { root: string; dataDir: string; log: (msg: string) => void }): UpdateContext | null {
  const chats = resolveChats(db);
  if (!chats) return null;
  return { api, db, chats, log: o.log, menu: new Menu({ api, db, chatId: chats.id, root: o.root, dataDir: o.dataDir, schedule: scheduleRunner(o.root) }) };
}

/** Більше посилань з одного повідомлення не беремо: кожне нове — два виклики Claude. */
const MAX_LINKS = 10;

/** Посилання з повідомлення: оголошення відомих сайтів і чи було серед них щось інше. */
export function extractLinks(message: ChatMessage): { links: { source: string; id: string; url: string }[]; unknown: boolean } {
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

const OFFSET = 'telegram:offset';
const FAILED = 'telegram:failed';
/** Скільки разів пробувати оновлення, яке не вдалося зберегти, перш ніж пропустити: одне зіпсоване не має блокувати решту. */
const MAX_TRIES = 3;

export async function fetchUpdates(api: TelegramApi, offset: string | undefined, timeoutS = 0, signal?: AbortSignal): Promise<Update[]> {
  // Перелік однаковий для всіх споживачів: Telegram запам'ятовує останній
  const body = { offset: Number(offset ?? 0), limit: 100, timeout: timeoutS, allowed_updates: ['callback_query', 'message'] };
  return (await api('getUpdates', body, { timeoutMs: (timeoutS + 15) * 1000, signal })) as Update[];
}
export const readOffset = (db: Db) => db.getMeta(OFFSET);

export interface Collected {
  votes: number;
  links: number;
}

/** Обробляє оновлення по одному; offset — теж після кожного, тож перерване посередині продовжиться з того самого місця. */
export async function handleUpdates(ctx: UpdateContext, updates: Update[]): Promise<Collected> {
  const total = { votes: 0, links: 0 };
  for (const update of updates) {
    let passed = false;
    /** Оновлення більше не прийде. Для оцінок і посилань — після запису в БД, для дій — перед виконанням. */
    const pass = () => {
      ctx.db.setMeta(OFFSET, String(update.update_id + 1));
      passed = true;
    };
    try {
      const got = await handle(ctx, update, pass);
      total.votes += got.votes ?? 0;
      total.links += got.links ?? 0;
    } catch (err) {
      ctx.log(`оновлення з чату: ${(err as Error).message}`);
      if (passed) continue;
      const [id, tries] = (ctx.db.getMeta(FAILED) ?? '').split(':');
      const n = id === String(update.update_id) ? Number(tries) + 1 : 1;
      ctx.db.setMeta(FAILED, `${update.update_id}:${n}`);
      if (n < MAX_TRIES) throw err;
      ctx.log(`оновлення з чату: не вдалося ${n} рази — пропускаю`);
    }
    if (!passed) pass();
  }
  return total;
}

/** Забирає все, що накопичилось (плагін, прогін). */
export async function collectUpdates(ctx: UpdateContext): Promise<Collected> {
  const total = { votes: 0, links: 0 };
  for (;;) {
    const updates = await fetchUpdates(ctx.api, readOffset(ctx.db));
    if (updates.length === 0) return total;
    const { votes, links } = await handleUpdates(ctx, updates);
    total.votes += votes;
    total.links += links;
  }
}

async function handle({ api, db, chats, menu }: UpdateContext, { message: m, callback_query: q }: Update, pass: () => void): Promise<Partial<Collected>> {
  if (m && String(m.chat.id) === chats.id && !m.from?.is_bot) {
    const { links, unknown } = extractLinks(m);
    for (const l of links) db.addLink(l.source, l.id, l.url, m.message_id);
    pass();
    if (links.length) {
      // 👀 — посилання прийнято: сама перевірка триває хвилину-дві, а під час прогону й довше
      await runSafe(api('setMessageReaction', { chat_id: chats.id, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👀' }] }));
      return { links: links.length };
    }
    const fromOwner = chats.owner !== null && String(m.from?.id) === chats.owner;
    if (unknown) {
      await runSafe(api('sendMessage', {
        chat_id: chats.id, text: UNKNOWN_LINK, link_preview_options: { is_disabled: true },
        reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true },
      }));
    } else if (fromOwner && m.text) {
      await menu.message(m.text);
    }
    return {};
  }

  // Старі повідомлення (понад 48 год) приходять без тексту, але з chat і message_id
  if (!q?.message) return {};
  const chat = String(q.message.chat.id);
  const vote = parseVote(q.data);
  if (vote) {
    // Кнопки під оголошеннями в попередній групі ще діють — але тільки для власника
    const fromOld = chats.old.includes(chat) && chats.owner !== null && String(q.from.id) === chats.owner;
    if (chat !== chats.id && !fromOld) return {};
    db.saveVote(vote.source, vote.id, q.from.id, vote.vote);
    pass();
    // Підтвердження необов'язкове: запізніле Telegram відхиляє, а незмінену клавіатуру не приймає
    await runSafe(api('answerCallbackQuery', { callback_query_id: q.id, text: 'Оцінку збережено' }));
    await runSafe(api('editMessageReplyMarkup', {
      chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: voteKeyboard(`${vote.source}:${vote.id}`, db.voteCounts(vote.source, vote.id)),
    }));
    return { votes: 1 };
  }
  if (q.data?.startsWith(MENU_PREFIX) && chat === chats.id && String(q.from.id) === chats.owner) {
    pass();
    await menu.press(q);
  }
  return {};
}
