import { isUnfurnished } from './analyze/index.ts';
import type { PhotoResult, TextResult } from './analyze/schemas.ts';

/** reject_reason оголошення без фото (на цей текст спираються SQL-запити в README). */
export const NO_PHOTOS = 'немає фото';

/** Причини відмови у форматі reject_reason (`текст:` / `фото N/10`); null — підходить. */
export const textRejection = (text: TextResult): string | null =>
  text.verdict === 'no' ? `текст: ${[...text.reasons, ...text.red_flags].join('; ')}` : null;

export function photoRejection(text: TextResult, photo: PhotoResult, scoreMin: number): string | null {
  if (photo.score < scoreMin) return `фото ${photo.score}/10 < ${scoreMin}: ${photo.summary_uk}`;
  if (isUnfurnished(text, photo)) return `фото ${photo.score}/10: без меблів — ${photo.furniture}`;
  return null;
}
