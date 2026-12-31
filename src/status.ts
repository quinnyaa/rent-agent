import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { City } from './cities.ts';
import type { Db } from './db.ts';
import { isLocked } from './lock.ts';
import { syncKey } from './sync.ts';
import { escapeHtml } from './telegram.ts';

/** Те саме, що показує плагін SwiftBar, для «📊 Стан» у чаті. */
export interface ScheduleState {
  state: 'on' | 'off' | 'missing';
  intervalMin: number | null;
  exitCode: number | null;
  /** launchd саме виконує плановий прогін (зокрема ще чекає на мережу, до появи run.lock). */
  jobRunning: boolean;
}

/** Вивід `schedule.sh status`. */
export function parseSchedule(text: string): ScheduleState {
  const int = (re: RegExp) => (text.match(re) ? Number(text.match(re)![1]) : null);
  return {
    state: text.includes('Стан: увімкнено') ? 'on' : text.includes('Стан: вимкнено') ? 'off' : 'missing',
    intervalMin: int(/^Інтервал: (\d+) хв/m),
    exitCode: int(/^Код виходу останнього запуску: (-?\d+)/m),
    jobRunning: /^Процес: running/m.test(text),
  };
}

export const INTERVAL_NAMES: Record<string, string> = { 60: 'щогодини', 180: 'кожні 3 год', 300: 'кожні 5 год', 1440: 'раз на добу' };
export const intervalName = (min: number) => INTERVAL_NAMES[min] ?? `кожні ${min} хв`;

export const runLock = (dataDir: string) => join(dataDir, 'run.lock');

const pad = (n: number) => String(n).padStart(2, '0');
/** «15:47» сьогодні, інакше «26.12 15:47». */
export function when(iso: string, now: Date): string {
  const d = new Date(iso);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${time}`;
}
function ago(iso: string, now: Date): string {
  const m = Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
  if (m < 1) return 'щойно';
  if (m < 60) return `${m} хв тому`;
  return m < 1440 ? `${Math.floor(m / 60)} год ${m % 60} хв тому` : `${Math.floor(m / 1440)} дн тому`;
}
const duration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} с` : `${Math.floor(s / 60)} хв ${s % 60} с`;
};

export function statusText(db: Db, city: City, schedule: ScheduleState, dataDir: string, now = new Date()): string {
  const running = isLocked(runLock(dataDir)) || schedule.jobRunning;
  const last = db.lastRun(city.name);
  const auth = db.getMeta('claude:auth_failed');
  const crashed = !!last && !last.finished_at && !running;
  const badExit = schedule.state === 'on' && !!schedule.exitCode;
  const icon = running ? '⏳' : schedule.state !== 'on' ? '⏸' : auth ? '🔑' : last?.error || crashed || badExit ? '⚠️' : '🏠';
  const lines = [`${icon} <b>Стан · ${escapeHtml(city.name)}</b>`];
  lines.push(
    schedule.state === 'on' ? `🗓 Автозапуск увімкнено${schedule.intervalMin ? ` · ${intervalName(schedule.intervalMin)}` : ''}`
      : schedule.state === 'off' ? '⏸ Автозапуск вимкнено' : '⏸ Автозапуск не встановлено',
  );
  if (running) lines.push(last && !last.finished_at ? `⏳ Іде прогін · з ${when(last.started_at, now)} (${ago(last.started_at, now)})` : '⏳ Іде прогін');
  if (!last) {
    lines.push('💤 У цьому місті ще не запускався');
  } else if (last.finished_at || crashed) {
    const how = crashed ? 'перервано' : last.error ? 'з помилками' : `${ago(last.started_at, now)}, тривав ${duration(Date.parse(last.finished_at!) - Date.parse(last.started_at))}`;
    lines.push(`${crashed || last.error ? '⚠️' : '✅'} Останній прогін: ${when(last.started_at, now)} · ${how}`);
  }
  if (last?.error) lines.push(`❗ ${escapeHtml(last.error.replace(/\s+/g, ' ').slice(0, 300))}`);
  if (badExit) lines.push(`❗ launchd: код виходу ${schedule.exitCode}`);
  if (schedule.state === 'on' && schedule.intervalMin && last) {
    // Відлік — від останнього планового прогону (ручні таймер launchd не зсувають) або від завантаження агента
    let loaded = '';
    try {
      loaded = readFileSync(join(dataDir, 'schedule.loaded'), 'utf-8').trim();
    } catch { /* агента ще не перезавантажували */ }
    const from = [db.getMeta('run:last_scheduled') || last.started_at, loaded].sort().at(-1)!;
    const next = new Date(Date.parse(from) + schedule.intervalMin * 60_000);
    lines.push(`⏭ Наступний: ${next <= now ? 'незабаром' : `~${when(next.toISOString(), now)}`}`);
  }
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const today = db.runStatsSince(midnight.toISOString(), city.name);
  lines.push('', `☀️ Сьогодні: запусків ${today.runs} · нових ${today.new_count} · підхожих ${today.matched}`, `⭐ Всього підхожих: ${db.matchedCount(city.name)}`);
  const sync = db.getMeta(syncKey(city.name));
  if (sync) {
    const { at, removed } = JSON.parse(sync) as { at: string; removed?: number };
    lines.push(`🧹 Остання звірка: ${when(at, now)} · видалено ${removed ?? 0}`);
  }
  if (auth) lines.push('', `🔑 Claude не авторизований з ${when(auth, now)} — оголошення не аналізуються. Увійти можна лише на самому Mac (вхід відкривається в браузері): плагін → «Увійти в Claude…» або <code>claude auth login</code>`);
  lines.push('', `<i>оновлено о ${now.toLocaleTimeString('uk-UA')}</i>`);
  return lines.join('\n');
}
