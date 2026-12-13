import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Налаштування, які користувач змінює з плагіна SwiftBar / `schedule.sh model …`: файл `<DATA_DIR>/settings.env`
 * (gitignored), рядки `KEY=value`. Простий формат — щоб плагін міг писати його звичайним bash без node/jq.
 * Читається на кожному прогоні, правки діють з наступного запуску.
 */
export const MODELS = ['sonnet', 'opus', 'haiku'] as const;
export type Model = (typeof MODELS)[number];

export const DEFAULT_TEXT_MODEL: Model = 'sonnet';
export const DEFAULT_PHOTO_MODEL: Model = 'haiku';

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

const isModel = (v: string): v is Model => (MODELS as readonly string[]).includes(v);

interface Candidate {
  /** Звідки значення — для попереджень у лозі. */
  name: string;
  value: string | undefined;
}

/**
 * Перше валідне значення з кандидатів (у порядку пріоритету). Сміття — попередження і перехід до наступного
 * кандидата (у кінці — типове значення), як `envInt`: одруківка не повинна ламати прогін.
 */
export function pickModel(candidates: Candidate[], fallback: Model, warn: (msg: string) => void = console.warn): Model {
  for (const { name, value } of candidates) {
    const v = value?.trim().toLowerCase();
    if (!v) continue;
    if (isModel(v)) return v;
    warn(`${name}=${JSON.stringify(value)} — очікується одна з моделей ${MODELS.join(' | ')}; ігнорую`);
  }
  return fallback;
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
  // Значення з env (зокрема з .env) мовчки перекриває вибір у плагіні — кажемо про це в лозі
  const shadow = (envKey: string, fileKey: string) => {
    const e = env[envKey]?.trim().toLowerCase();
    const f = file[fileKey]?.trim().toLowerCase();
    if (e && f && e !== f) warn(`${envKey}=${e} з оточення/.env перекриває ${fileKey}=${f} з settings.env (вибір у плагіні)`);
  };
  if (!opts.cliText) shadow('CLAUDE_TEXT_MODEL', 'TEXT_MODEL');
  if (!opts.cliPhoto) shadow('CLAUDE_MODEL', 'PHOTO_MODEL');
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
