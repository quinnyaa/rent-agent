import type { ListingRow } from './db.ts';

export interface SyncResult {
  /** Скільки записів БД не було в поточному пошуку (стільки сторінок перевірено). */
  checked: number;
  /** Сторінки немає — видалено з БД і з диска. */
  removed: number;
  /** Сторінка ще відкривається, хоч у пошуку оголошення немає (зарезервоване, поза фільтром тощо) — лишається. */
  alive: number;
  /** Перевірити не вдалося (мережа, невідоме джерело) — лишається до наступної звірки. */
  unknown: number;
}

interface SyncOptions {
  /** true — сторінка є, false — оголошення видалене, null — перевірити не вдалося. */
  isAlive: (row: ListingRow) => Promise<boolean | null>;
  remove: (row: ListingRow) => void;
  /** У dry-run нічого не видаляється, лише рахується й логується. */
  dryRun?: boolean;
  log?: (msg: string) => void;
}

/**
 * Звірка БД із сайтом (`--sync`): `rows` — записи, яких не було в поточному пошуку. Кожен перевіряється окремо;
 * видаляється лише той, чия сторінка точно не відкривається — сама відсутність у пошуку не є причиною видаляти.
 */
export async function syncGone(rows: ListingRow[], { isAlive, remove, dryRun = false, log = () => {} }: SyncOptions): Promise<SyncResult> {
  const result: SyncResult = { checked: rows.length, removed: 0, alive: 0, unknown: 0 };
  for (const row of rows) {
    let alive: boolean | null;
    try {
      alive = await isAlive(row);
    } catch {
      alive = null;
    }
    if (alive === false) {
      result.removed++;
      if (!dryRun) remove(row);
      log(`звірка: ${row.id} (${row.status}) сторінки немає → ${dryRun ? 'було б видалено (dry-run)' : 'видалено з БД'}`);
    } else if (alive === true) {
      result.alive++;
      log(`звірка: ${row.id} (${row.status}) немає в пошуку, але сторінка відкривається → лишаю`);
    } else {
      result.unknown++;
      log(`звірка: ${row.id} (${row.status}) не вдалося перевірити → лишаю`);
    }
  }
  return result;
}

/** Остання звірка — своя в кожного міста: звірка Попрада нічого не каже про записи Кошиць. Ключ читає й плагін SwiftBar. */
export const syncKey = (city: string) => `sync:last:${city}`;

/** Як часто плановий (launchd) прогін сам робить звірку. */
export const AUTO_SYNC_INTERVAL_MS = 24 * 3600_000;

/**
 * Чи пора плановому прогону робити звірку: `meta[syncKey(місто)]` (JSON `{at, …}`) відсутній, зіпсований, без `at`
 * або старший за `intervalMs`. Ручна звірка (`--sync`) теж його оновлює, тож після неї автозвірка чекає добу.
 */
export function syncDue(lastRaw: string | undefined, now: Date = new Date(), intervalMs = AUTO_SYNC_INTERVAL_MS): boolean {
  if (!lastRaw) return true;
  let at: number;
  try {
    at = Date.parse((JSON.parse(lastRaw) as { at?: unknown }).at as string);
  } catch {
    return true;
  }
  if (Number.isNaN(at)) return true;
  return now.getTime() - at >= intervalMs;
}

export function syncLine(r: SyncResult, dryRun = false): string {
  if (r.checked === 0) return '🧹 Звірка: усі оголошення з БД є в пошуку';
  return (
    `🧹 Звірка: поза пошуком ${r.checked} · ${dryRun ? 'було б видалено' : 'видалено'} ${r.removed} · ще живі ${r.alive}` +
    (r.unknown ? ` · не перевірено ${r.unknown}` : '')
  );
}
