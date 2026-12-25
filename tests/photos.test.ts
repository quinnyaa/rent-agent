import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { analyzePhotos } from '../src/analyze/index.ts';
import { downloadPhotos } from '../src/photos.ts';

const calls = vi.hoisted(() => ({ queued: 0, release: [] as (() => void)[], opts: null as Record<string, unknown> | null }));
vi.mock('../src/http.ts', async (orig) => ({
  ...(await orig<typeof import('../src/http.ts')>()),
  fetchBuffer: vi.fn(async (url: string) => {
    calls.queued++;
    await new Promise<void>((r) => calls.release.push(r));
    if (url.endsWith('bad')) throw new Error('HTTP 404');
    return sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).jpeg().toBuffer();
  }),
}));
vi.mock('../src/claude.ts', async (orig) => ({
  ...(await orig<typeof import('../src/claude.ts')>()),
  askJson: vi.fn(async (_p: string, _s: unknown, opts: Record<string, unknown>) => void (calls.opts = opts)),
}));

it('усі фото оголошення стають у чергу разом; збій одного не заважає, номери зберігаються; аналіз — без роздумів', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rent-photos-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const done = downloadPhotos(['1', 'bad', '3'], dir);
  expect(calls.queued).toBe(3); // інакше між фото встигали б ставати сторінки
  calls.release.forEach((r) => r());
  expect(await done).toEqual(['01.jpg', '03.jpg']);
  await analyzePhotos({ title: 'T' } as never, { summary_uk: '' } as never, dir, ['01.jpg'], 'haiku', undefined, 'Košice');
  expect(calls.opts).toMatchObject({ model: 'haiku', thinking: false });
});
