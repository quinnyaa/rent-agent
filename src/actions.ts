import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { BUDGET_MAX, BUDGET_MIN, EFFORTS, MODELS } from './settings.ts';

/**
 * Дії з чату — лише через scripts/schedule.sh і лише з цього списку: довільний текст із Telegram в аргументи не потрапляє
 * (єдине змінне значення — сума бюджету, ціле в межах). `budget … ask` немає навмисно: це вікно на екрані Mac.
 */
export const MENU_CITIES = ['poprad', 'kosice', 'presov', 'mikulas'] as const;
export const INTERVALS = ['60', '180', '300', '1440'] as const;

export const validBudget = (s: string): boolean => /^[1-9]\d{2,4}$/.test(s) && Number(s) >= BUDGET_MIN && Number(s) <= BUDGET_MAX;

const oneOf = (values: readonly string[]) => (s: string) => values.includes(s);
const ALLOWED: Record<string, ((s: string) => boolean)[]> = {
  status: [],
  'run-now': [],
  sync: [],
  disable: [],
  interval: [oneOf(INTERVALS)],
  city: [oneOf(MENU_CITIES)],
  budget: [oneOf(MENU_CITIES), (s) => s === 'default' || validBudget(s)],
  model: [oneOf(['text', 'photo']), oneOf(MODELS)],
  effort: [oneOf(['text', 'photo']), oneOf([...EFFORTS, 'default'])],
};

export function isAllowed([command, ...params]: string[]): boolean {
  const checks = Object.hasOwn(ALLOWED, command) ? ALLOWED[command] : undefined;
  return checks !== undefined && checks.length === params.length && checks.every((ok, i) => ok(params[i]));
}

/**
 * Чисте оточення для дочірніх процесів: бот живе тижнями й тримає `.env`, прочитаний на старті, а dotenv уже заданих змінних
 * не перекриває — прогін із повним process.env працював би зі старими налаштуваннями.
 */
export const childEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL'].flatMap((k) => (env[k] ? [[k, env[k]]] : [])));

export interface ActionResult {
  ok: boolean;
  /** Що відповів schedule.sh (за відмови — причина зі stderr). */
  text: string;
}
export type Schedule = (...args: string[]) => Promise<ActionResult>;

const TIMEOUT_MS = 60_000;

/** `detached` — власна група процесів: прогін, запущений з бота, не завершується разом із ним (і AbandonProcessGroup у plist). */
export const scheduleRunner = (root: string, script = join(root, 'scripts/schedule.sh')): Schedule => (...args) => {
  if (!isAllowed(args)) return Promise.resolve({ ok: false, text: 'Невідома дія' });
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', [script, ...args], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf-8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf-8').on('data', (d: string) => (err += d));
    // Не вбиваємо: перерване посередині перезавантаження агента лишило б розклад вимкненим
    const timer = setTimeout(() => resolve({ ok: false, text: 'Команда триває довше хвилини — перевірте «📊 Стан»' }), TIMEOUT_MS);
    const done = (result: ActionResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    child.on('error', (e) => done({ ok: false, text: e.message }));
    child.on('close', (code) => done({ ok: code === 0, text: (code === 0 ? out : err || out).trim() || `код виходу ${code}` }));
  });
};

/** Перевірка посилань із чату окремим процесом (feedback-cli.ts): вона триває хвилини, а меню має відповідати одразу. */
export function startLinkCheck(root: string) {
  const child = spawn('/bin/bash', [join(root, 'scripts/feedback.sh')], { cwd: root, detached: true, stdio: 'ignore', env: childEnv() });
  child.on('error', () => undefined);
  child.unref();
}
