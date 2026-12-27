import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CITIES, DEFAULT_CITY } from './cities.ts';
import { envInt } from './env.ts';

/**
 * Налаштування, які користувач змінює з плагіна SwiftBar / `schedule.sh model|effort …`: файл `<DATA_DIR>/settings.env`
 * (gitignored), рядки `KEY=value`. Простий формат — щоб плагін міг писати його звичайним bash без node/jq.
 * Читається на кожному прогоні, правки діють з наступного запуску.
 */
export const MODELS = ['sonnet', 'opus', 'haiku'] as const;
export type Model = (typeof MODELS)[number];

export const DEFAULT_TEXT_MODEL: Model = 'sonnet';
export const DEFAULT_PHOTO_MODEL: Model = 'haiku';

/** Рівні `claude --effort`. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const DEFAULT_TEXT_EFFORT: Effort = 'max';
/** Фото: типово `--effort` не передається — рівень обирає сам CLI. */
export const DEFAULT_PHOTO_EFFORT = undefined;

export const settingsFile = (dataDir: string) => join(dataDir, 'settings.env');

/** `KEY=value` по рядку; порожні рядки, `#`-коментарі й сміття пропускаються. Файлу немає → {}. */
export function readSettingsFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

interface Candidate {
  /** Звідки значення — для попереджень у лозі. */
  name: string;
  value: string | undefined;
}

/**
 * Перше валідне значення з кандидатів (у порядку пріоритету). Сміття — попередження і перехід до наступного
 * кандидата (у кінці — типове значення), як `envInt`: одруківка не повинна ламати прогін.
 */
function pick<T extends string, F>(candidates: Candidate[], allowed: readonly T[], what: string, fallback: F, warn: (msg: string) => void): T | F {
  for (const { name, value } of candidates) {
    const v = value?.trim().toLowerCase();
    if (!v) continue;
    const found = allowed.find((a) => a === v);
    if (found) return found;
    warn(`${name}=${JSON.stringify(value)} — очікується ${what} ${allowed.join(' | ')}; ігнорую`);
  }
  return fallback;
}

export const pickModel = (candidates: Candidate[], fallback: Model, warn: (msg: string) => void = console.warn): Model =>
  pick(candidates, MODELS, 'одна з моделей', fallback, warn);

/** Значення з env (зокрема з .env) мовчки перекриває вибір у плагіні — кажемо про це в лозі. */
function warnShadowed(env: NodeJS.ProcessEnv, file: Record<string, string>, envKey: string, fileKey: string, warn: (msg: string) => void) {
  const e = env[envKey]?.trim().toLowerCase();
  const f = file[fileKey]?.trim().toLowerCase();
  if (e && f && e !== f) warn(`${envKey}=${e} з оточення/.env перекриває ${fileKey}=${f} з settings.env (вибір у плагіні)`);
}

export interface ModelChoice {
  text: Model;
  photo: Model;
}

/**
 * Моделі для тексту і фото. Пріоритет: аргумент CLI > env > `settings.env` > типове.
 * Текст: `--text-model` > `CLAUDE_TEXT_MODEL` > `TEXT_MODEL` у файлі > sonnet.
 * Фото: `--model` (стара назва, лишається для сумісності) > `CLAUDE_MODEL` > `PHOTO_MODEL` у файлі > haiku.
 */
export function resolveModels(
  opts: { cliText?: string; cliPhoto?: string; env?: NodeJS.ProcessEnv; file?: Record<string, string> },
  warn: (msg: string) => void = console.warn,
): ModelChoice {
  const env = opts.env ?? process.env;
  const file = opts.file ?? {};
  if (!opts.cliText) warnShadowed(env, file, 'CLAUDE_TEXT_MODEL', 'TEXT_MODEL', warn);
  if (!opts.cliPhoto) warnShadowed(env, file, 'CLAUDE_MODEL', 'PHOTO_MODEL', warn);
  return {
    text: pickModel(
      [
        { name: '--text-model', value: opts.cliText },
        { name: 'CLAUDE_TEXT_MODEL', value: env.CLAUDE_TEXT_MODEL },
        { name: 'settings.env TEXT_MODEL', value: file.TEXT_MODEL },
      ],
      DEFAULT_TEXT_MODEL,
      warn,
    ),
    photo: pickModel(
      [
        { name: '--model', value: opts.cliPhoto },
        { name: 'CLAUDE_MODEL', value: env.CLAUDE_MODEL },
        { name: 'settings.env PHOTO_MODEL', value: file.PHOTO_MODEL },
      ],
      DEFAULT_PHOTO_MODEL,
      warn,
    ),
  };
}

/**
 * `SONNET_MODEL_ID` у settings.env — точна версія, на яку вказує аліас `sonnet` (напр. claude-sonnet-5-6): дочірній
 * `claude` отримує її в ANTHROPIC_DEFAULT_SONNET_MODEL. Типово не задано — версію обирає CLI.
 */
export function resolveSonnetId(file: Record<string, string>, warn: (msg: string) => void = console.warn): string | undefined {
  const id = file.SONNET_MODEL_ID?.trim();
  if (!id) return undefined;
  if (/^claude-[a-z0-9.-]+$/i.test(id)) return id;
  warn(`settings.env SONNET_MODEL_ID=${JSON.stringify(id)} — очікується повний ID на зразок claude-sonnet-5-6; ігнорую`);
  return undefined;
}

export interface EffortChoice {
  text: Effort;
  /** undefined — не передавати `--effort`, рівень обирає CLI. */
  photo: Effort | undefined;
}

/**
 * Effort для тексту і фото. Пріоритет: env > `settings.env` > типове.
 * Текст: `CLAUDE_TEXT_EFFORT` > `TEXT_EFFORT` у файлі > max. Фото: `CLAUDE_PHOTO_EFFORT` > `PHOTO_EFFORT` у файлі > не задано.
 */
export function resolveEfforts(
  opts: { env?: NodeJS.ProcessEnv; file?: Record<string, string> },
  warn: (msg: string) => void = console.warn,
): EffortChoice {
  const env = opts.env ?? process.env;
  const file = opts.file ?? {};
  const resolve = <F>(envKey: string, fileKey: string, fallback: F) => {
    warnShadowed(env, file, envKey, fileKey, warn);
    return pick(
      [
        { name: envKey, value: env[envKey] },
        { name: `settings.env ${fileKey}`, value: file[fileKey] },
      ],
      EFFORTS,
      'один із рівнів',
      fallback,
      warn,
    );
  };
  return {
    text: resolve('CLAUDE_TEXT_EFFORT', 'TEXT_EFFORT', DEFAULT_TEXT_EFFORT),
    photo: resolve('CLAUDE_PHOTO_EFFORT', 'PHOTO_EFFORT', DEFAULT_PHOTO_EFFORT),
  };
}

/** «текст sonnet · max, фото haiku» — для логу й підсумку в Telegram; effort фото показуємо, лише якщо його задано. */
export const describeChoice = (models: ModelChoice, efforts: EffortChoice): string =>
  `текст ${models.text} · ${efforts.text}, фото ${models.photo}${efforts.photo ? ` · ${efforts.photo}` : ''}`;

/**
 * Ключ міста пошуку. Пріоритет: `--city` > env `CITY` > `CITY` у `settings.env` (плагін, `schedule.sh city`) > poprad.
 * Хибне значення з CLI — помилка (як і раніше, `getCity` у run.ts); з env чи файлу — попередження і наступне джерело.
 */
export function resolveCityKey(
  opts: { cli?: string; env?: NodeJS.ProcessEnv; file?: Record<string, string> },
  warn: (msg: string) => void = console.warn,
): string {
  if (opts.cli) return opts.cli;
  const env = opts.env ?? process.env;
  const file = opts.file ?? {};
  warnShadowed(env, file, 'CITY', 'CITY', warn);
  return pick(
    [
      { name: 'CITY', value: env.CITY },
      { name: 'settings.env CITY', value: file.CITY },
    ],
    Object.keys(CITIES),
    'одне з міст',
    DEFAULT_CITY.key,
    warn,
  );
}

/** Межа ціни в критеріях і топі, доки бюджет міста не задано (пошук тоді — за фільтром міста в cities.ts). */
export const DEFAULT_BUDGET = 800;
export const BUDGET_MIN = 100;
export const BUDGET_MAX = 10_000;

/** Ключ бюджету в settings.env: BUDGET_POPRAD, BUDGET_KOSICE… — у кожного міста свій. */
export const budgetKey = (cityKey: string) => `BUDGET_${cityKey.toUpperCase()}`;

/** Бюджет «до», € за місяць, для міста (плагін, `schedule.sh budget`). Не задано або сміття (з попередженням) → undefined. */
export function resolveBudget(cityKey: string, file: Record<string, string>, warn: (msg: string) => void = console.warn): number | undefined {
  const key = budgetKey(cityKey);
  const raw = file[key]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (/^\d+$/.test(raw) && n >= BUDGET_MIN && n <= BUDGET_MAX) return n;
  warn(`settings.env ${key}=${JSON.stringify(raw)} — очікується ціле число від ${BUDGET_MIN} до ${BUDGET_MAX}; ігнорую`);
  return undefined;
}

/** Топ — лише до цієї місячної суми (з енергіями, якщо вони відомі): env TOP_PRICE_MAX > бюджет міста > 800. */
export const resolveTopPrice = (budget: number | undefined): number => envInt('TOP_PRICE_MAX', budget ?? DEFAULT_BUDGET, 1, 100_000);
