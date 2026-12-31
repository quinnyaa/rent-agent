import type { Db } from './db.ts';
import { sleep } from './http.ts';

/** Виклики Bot API для меню, оцінок і посилань (оголошення й підсумки шле TelegramNotifier у telegram.ts зі своєю чергою). */
export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}
export type TelegramApi = (method: string, body: Record<string, unknown> | FormData, opts?: CallOptions) => Promise<unknown>;

/** Відмова самого Telegram (а не мережі): зі статусом і паузою, яку він просить. */
export class TelegramError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number) {
    super(message);
  }
}

/** Довшу паузу після 429 не чекаємо: відповідь на кнопку тоді вже нікому не потрібна. */
const MAX_FLOOD_WAIT_S = 30;

export const telegramApi = (token: string): TelegramApi => {
  const call = async (method: string, body: Record<string, unknown> | FormData, { timeoutMs = 15_000, signal }: CallOptions): Promise<unknown> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    let json: { ok?: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } };
    try {
      res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      json = (await res.json().catch((err: Error) => {
        if (signal?.aborted || timeout.aborted) throw err;
        return {};
      })) as typeof json;
    } catch (err) {
      throw new Error(`Telegram ${method}: ${(err as Error).message}`, { cause: err });
    }
    if (!json.ok) throw new TelegramError(`Telegram ${method}: ${res.status} ${json.description ?? ''}`, res.status, json.parameters?.retry_after);
    return json.result;
  };
  return async (method, body, opts = {}) => {
    try {
      return await call(method, body, opts);
    } catch (err) {
      // getUpdates чекає сам цикл опитування (backoffMs)
      let wait = err instanceof TelegramError && err.status === 429 ? (err.retryAfter ?? 5) : Infinity;
      // Обрив зв'язку: offset уже зсунуто, без повтору натискання лишилось би без відповіді. Після таймауту — ні: запит міг дійти, вийшов би дубль
      if (!(err instanceof TelegramError) && ((err as Error).cause as Error | undefined)?.name === 'TypeError') wait = 1;
      if (method === 'getUpdates' || wait > MAX_FLOOD_WAIT_S) throw err;
      await sleep((wait + 1) * 1000);
      return call(method, body, opts);
    }
  };
};

/** Пауза після `failures`-ї поспіль невдалої спроби отримати оновлення: мережі після сну Mac може не бути довго. */
export function backoffMs(err: unknown, failures: number): number {
  if (err instanceof TelegramError) {
    if (err.status === 429) return ((err.retryAfter ?? 5) + 1) * 1000;
    // Хибний токен сам не виправиться
    if (err.status === 401 || err.status === 404) return 5 * 60_000;
  }
  return Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
}

const chatMeta = (envId: string) => `telegram:chat:${envId}`;
/** Чинний ID чату: TELEGRAM_CHAT_ID або новий, якщо Telegram перетворив цю групу на супергрупу. */
export const currentChatId = (db: Db, envId: string): string => db.getMeta(chatMeta(envId)) || envId;
export const rememberChatId = (db: Db, envId: string, newId: string) => db.setMeta(chatMeta(envId), newId);

export interface Chats {
  /** Чат, куди йдуть повідомлення; звідси приймаються оцінки й посилання. */
  id: string;
  /** Власник: в особистому чаті chat id = user id. null — чат є групою, меню вимкнене. */
  owner: string | null;
  /** Попередній чат (TELEGRAM_OLD_CHAT_ID) — і старий, і новий ID, якщо він став супергрупою. Звідси — лише оцінки власника. */
  old: string[];
}

export function resolveChats(db: Db, env: NodeJS.ProcessEnv = process.env): Chats | null {
  const envId = env.TELEGRAM_CHAT_ID?.trim();
  if (!envId) return null;
  const oldId = env.TELEGRAM_OLD_CHAT_ID?.trim();
  const id = currentChatId(db, envId);
  return { id, owner: /^\d+$/.test(id) ? id : null, old: oldId ? [...new Set([oldId, currentChatId(db, oldId)])] : [] };
}
