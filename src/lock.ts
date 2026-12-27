import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Процес, що стартував пізніше за появу файлу, створити його не міг. Запас — на округлення часу старту до секунд. */
const START_SLACK_MS = 5000;

/**
 * Чи lock справді належить живому процесу `pid`. Після перезавантаження Mac файл лишається, а його PID може дістатися
 * чужому процесу — тоді бот не стартував би ніколи. Не вдалося дізнатись час старту → вважаємо, що належить.
 */
function holds(path: string, pid: number): boolean {
  if (!pid || !isAlive(pid)) return false;
  if (pid === process.pid) return true;
  try {
    // UTC з обох боків: часовий пояс Mac міг змінитись, поки процес працює
    const started = Date.parse(`${execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf-8', env: { LC_ALL: 'C', TZ: 'UTC' } }).trim()} UTC`);
    return Number.isNaN(started) || started <= statSync(path).mtimeMs + START_SLACK_MS;
  } catch {
    return true;
  }
}

/** Чи тримає lock живий процес. */
export function isLocked(path: string): boolean {
  try {
    return holds(path, Number(readFileSync(path, 'utf-8').trim()));
  } catch {
    return false;
  }
}

/** Повертає функцію звільнення або null, якщо інший запуск ще працює. */
export function acquireLock(path: string): (() => void) | null {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const pid = Number(readFileSync(path, 'utf-8').trim());
      if (holds(path, pid)) return null;
      // Застарілий lock (процес помер, Mac перезавантажили тощо)
      rmSync(path, { force: true });
    }
  }
  return null;
}
