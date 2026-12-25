import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CITY } from '../cities.ts';
import { askJson } from '../claude.ts';
import { encodeForModel, MAX_PHOTOS } from '../photos.ts';
import { DEFAULT_BUDGET, type Effort } from '../settings.ts';
import type { Listing } from '../sources/types.ts';
import { PhotoResultSchema, TextResultSchema, type PhotoResult, type TextResult } from './schemas.ts';

const ROOT = new URL('../../', import.meta.url);
// Читаємо щоразу, щоб правки criteria.md/промптів діяли без перезапуску
const read = (rel: string) => readFileSync(new URL(rel, ROOT), 'utf-8');

export function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) => vars[key] ?? m);
}

/** criteria.md з підставленими містом ({{city}}) і бюджетом ({{budget}}). */
// criteria.md — особистий файл (у .gitignore); якщо його ще не створили, береться приклад із репозиторію.
const criteriaFile = () => (existsSync(new URL('criteria.md', ROOT)) ? 'criteria.md' : 'criteria.example.md');
const criteria = (city: string, budget: number) => fillTemplate(read(criteriaFile()).trim(), { city, budget: String(budget) });

export interface PriceChange {
  from: number | null;
  to: number | null;
}

export function buildTextPrompt(l: Listing, priceChange?: PriceChange, city: string = DEFAULT_CITY.name, taste = '', budget = DEFAULT_BUDGET): string {
  return fillTemplate(read('prompts/text.md'), {
    // Приклади з оцінок 👍/👎 (tasteExamples) — порожньо, доки оцінок мало
    taste: taste ? `\n\n${fillTemplate(read('prompts/taste.md').trim(), { examples: taste })}` : '',
    city,
    criteria: criteria(city, budget),
    source: l.source,
    url: l.url,
    title: l.title,
    price: l.priceText || 'не вказано',
    location: l.location,
    date: l.date ?? 'невідомо',
    photo_count: String(l.photoUrls.length),
    price_note: priceChange ? `Note: the price changed from ${priceChange.from ?? '?'} € to ${priceChange.to ?? '?'} €.` : '',
    description: l.description,
  });
}

type Log = (msg: string) => void;

// Модель для тексту — з налаштувань (src/settings.ts: --text-model / CLAUDE_TEXT_MODEL / data/settings.env), типово sonnet.
// Без «роздумів»: на замірах утричі дешевше і вп'ятеро швидше, ніж effort high з роздумами. Замість роздумів модель
// заповнює must_have (перевірка кожної обов'язкової вимоги) перед вердиктом. Effort без роздумів на вартість
// не впливає (заміри low/high/max однакові) — тому типово max; змінюється в налаштуваннях (resolveEfforts).

export async function analyzeText(l: Listing, priceChange: PriceChange | undefined, city: string, model: string, effort: Effort, log?: Log, taste = '', budget = DEFAULT_BUDGET): Promise<TextResult> {
  const result = await askJson(buildTextPrompt(l, priceChange, city, taste, budget), TextResultSchema, {
    model, effort, thinking: false, timeoutMs: 180_000, tag: 'текст', log,
  });
  return enforceMustHave(result);
}

/**
 * Квартира без меблів — за висновком моделі з тексту або з фото (не за ключовими словами). Такі не надсилаємо і не
 * показуємо в топі. «Частково» і «невідомо» — не відмова.
 */
export const isUnfurnished = (text: TextResult, photo?: PhotoResult): boolean =>
  text.extracted.furnished === 'no' || photo?.furnished === 'no';

/** Якщо модель сама позначила обов'язкову вимогу як невиконану або квартиру як немебльовану, а вердикт дала інший — вердикт `no`. */
export function enforceMustHave(r: TextResult): TextResult {
  if (r.verdict === 'no') return r;
  const failed = (r.must_have ?? []).filter((m) => m.met === false).map((m) => `Не виконано: ${m.requirement} — ${m.evidence}`);
  if (!failed.length && isUnfurnished(r)) failed.push('Не виконано: квартира без меблів');
  if (!failed.length) return r;
  return { ...r, verdict: 'no', red_flags: [...failed, ...r.red_flags] };
}

/** Усі фото оголошення йдуть прямо в повідомленні (зменшені до 768 px), без інструментів — один хід. `effort` undefined — рівень обирає CLI. */
export async function analyzePhotos(l: Listing, text: TextResult, photoDir: string, files: string[], model: string, effort: Effort | undefined, city: string, log?: Log, budget = DEFAULT_BUDGET): Promise<PhotoResult> {
  const used = files.slice(0, MAX_PHOTOS);
  const prompt = fillTemplate(read('prompts/photos.md'), {
    city,
    photo_count: String(used.length),
    listing_summary: `${l.title}\n${text.summary_uk}`,
    criteria: criteria(city, budget),
  });
  const images = await Promise.all(used.map((f) => encodeForModel(join(photoDir, f))));
  return askJson(prompt, PhotoResultSchema, { model, effort, images, thinking: false, timeoutMs: 600_000, tag: `фото (${used.length} шт.)`, log });
}
