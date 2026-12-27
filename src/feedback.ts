import type { VoteRow } from './db.ts';

/**
 * Оцінки 👍/👎 з кнопок під оголошеннями: приклади для промпта, нагадування й звіт. Самі натискання забирає updates.ts.
 * Оцінки лише зберігаються — нічого не відсіюють.
 */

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
