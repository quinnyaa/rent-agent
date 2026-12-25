import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { describeChoice, pickModel, readSettingsFile, resolveCityKey, resolveEfforts, resolveModels, resolveSonnetId, settingsFile } from '../src/settings.ts';
import type { TextResult } from '../src/analyze/schemas.ts';
import type { Listing } from '../src/sources/types.ts';

const dir = mkdtempSync(join(tmpdir(), 'rent-settings-'));

describe('settings.env', () => {
  it('читає KEY=value, пропускає коментарі, порожні рядки й сміття; знімає лапки', () => {
    const path = settingsFile(dir);
    writeFileSync(path, '# моделі\nTEXT_MODEL=opus\n\n  PHOTO_MODEL = "sonnet"  \nце сміття\nlower=x\n');
    expect(readSettingsFile(path)).toEqual({ TEXT_MODEL: 'opus', PHOTO_MODEL: 'sonnet' });
  });

  it('файлу немає → порожньо', () => {
    expect(readSettingsFile(join(dir, 'нема.env'))).toEqual({});
  });
});

describe('вибір моделей', () => {
  const quiet = () => {};

  it('нічого не задано → sonnet для тексту, haiku для фото', () => {
    expect(resolveModels({ env: {}, file: {} }, quiet)).toEqual({ text: 'sonnet', photo: 'haiku' });
  });

  it('файл задає обидві моделі', () => {
    expect(resolveModels({ env: {}, file: { TEXT_MODEL: 'opus', PHOTO_MODEL: 'sonnet' } }, quiet)).toEqual({ text: 'opus', photo: 'sonnet' });
  });

  it('пріоритет: CLI > env > файл', () => {
    const file = { TEXT_MODEL: 'haiku', PHOTO_MODEL: 'haiku' };
    const env = { CLAUDE_TEXT_MODEL: 'opus', CLAUDE_MODEL: 'opus' };
    expect(resolveModels({ env, file }, quiet)).toEqual({ text: 'opus', photo: 'opus' });
    expect(resolveModels({ cliText: 'sonnet', cliPhoto: 'sonnet', env, file }, quiet)).toEqual({ text: 'sonnet', photo: 'sonnet' });
  });

  it('сміття — попередження і наступне джерело (зрештою типове); регістр і пробіли не важать', () => {
    const warns: string[] = [];
    const r = resolveModels({ cliPhoto: 'gpt-4', env: { CLAUDE_TEXT_MODEL: 'Opus ' }, file: { PHOTO_MODEL: 'sonet' } }, (m) => warns.push(m));
    expect(r).toEqual({ text: 'opus', photo: 'haiku' });
    expect(warns.join('\n')).toMatch(/--model="gpt-4"/);
    expect(warns.join('\n')).toMatch(/PHOTO_MODEL="sonet"/);
    expect(pickModel([{ name: 'x', value: '' }], 'sonnet', quiet)).toBe('sonnet');
  });

  it('попереджає, коли env перекриває вибір із файлу (плагіна)', () => {
    const warns: string[] = [];
    resolveModels({ env: { CLAUDE_MODEL: 'haiku' }, file: { PHOTO_MODEL: 'opus' } }, (m) => warns.push(m));
    expect(warns).toEqual([expect.stringMatching(/CLAUDE_MODEL=haiku .* перекриває PHOTO_MODEL=opus/)]);
  });
});

describe('вибір effort', () => {
  const quiet = () => {};

  it('нічого не задано → max для тексту, фото — без --effort', () => {
    expect(resolveEfforts({ env: {}, file: {} }, quiet)).toEqual({ text: 'max', photo: undefined });
  });

  it('пріоритет: env > файл; перекриття вибору з плагіна — попередження', () => {
    const warns: string[] = [];
    const file = { TEXT_EFFORT: 'low', PHOTO_EFFORT: 'high' };
    expect(resolveEfforts({ env: {}, file }, quiet)).toEqual({ text: 'low', photo: 'high' });
    expect(resolveEfforts({ env: { CLAUDE_PHOTO_EFFORT: 'XHigh ' }, file }, (m) => warns.push(m))).toEqual({ text: 'low', photo: 'xhigh' });
    expect(warns).toEqual([expect.stringMatching(/CLAUDE_PHOTO_EFFORT=xhigh .* перекриває PHOTO_EFFORT=high/)]);
  });

  it('сміття — попередження і типове значення', () => {
    const warns: string[] = [];
    expect(resolveEfforts({ env: {}, file: { TEXT_EFFORT: 'ultra', PHOTO_EFFORT: 'maximum' } }, (m) => warns.push(m))).toEqual({ text: 'max', photo: undefined });
    expect(warns).toHaveLength(2);
  });

  it('рядок для логу й Telegram: effort фото лише якщо заданий', () => {
    const models = { text: 'sonnet', photo: 'haiku' } as const;
    expect(describeChoice(models, { text: 'max', photo: undefined })).toBe('текст sonnet · max, фото haiku');
    expect(describeChoice(models, { text: 'low', photo: 'high' })).toBe('текст sonnet · low, фото haiku · high');
  });
});

describe('analyzeText / analyzePhotos беруть модель і effort з налаштувань', () => {
  const argsFile = join(dir, 'args');
  let analyze: typeof import('../src/analyze/index.ts');

  beforeAll(async () => {
    process.env.CLAUDE_BIN = new URL('./bin/fake-claude.mjs', import.meta.url).pathname;
    process.env.FAKE_CLAUDE_LOG = join(dir, 'log');
    process.env.FAKE_CLAUDE_REPLY = 'text';
    process.env.FAKE_CLAUDE_ARGS = argsFile;
    analyze = await import('../src/analyze/index.ts');
  });

  const listing: Listing = {
    source: 'bazos', id: '1', url: 'https://reality.bazos.sk/inzerat/1/x.php', title: 'Byt', price: 500,
    priceText: '500 €', location: 'Poprad', date: null, description: 'Pekný byt', photoUrls: [],
  };
  const lastArgs = () => JSON.parse(readFileSync(argsFile, 'utf-8').trim().split('\n').at(-1)!) as string[];

  it('передає в CLI модель і effort тексту', async () => {
    const models = resolveModels({ env: {}, file: { TEXT_MODEL: 'opus' } }, () => {});
    const r = await analyze.analyzeText(listing, undefined, 'Poprad', models.text, 'high');
    expect(r.verdict).toBe('maybe');
    const args = lastArgs();
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
  });

  it('фото: --effort передається лише якщо заданий', async () => {
    const text = { verdict: 'maybe', summary_uk: 'тест' } as TextResult;
    // Фейковий CLI відповідає схемою тексту — для фото вона невалідна; тут важливі лише аргументи виклику
    await analyze.analyzePhotos(listing, text, dir, [], 'haiku', undefined, 'Poprad').catch(() => {});
    expect(lastArgs()).toContain('haiku');
    expect(lastArgs()).not.toContain('--effort');
    await analyze.analyzePhotos(listing, text, dir, [], 'haiku', 'low', 'Poprad').catch(() => {});
    expect(lastArgs()[lastArgs().indexOf('--effort') + 1]).toBe('low');
  });
});

describe('resolveCityKey', () => {
  const warns: string[] = [];
  const warn = (m: string) => warns.push(m);
  it('--city > env CITY > settings.env CITY > poprad', () => {
    expect(resolveCityKey({ env: {}, file: {} }, warn)).toBe('poprad');
    expect(resolveCityKey({ env: {}, file: { CITY: 'kosice' } }, warn)).toBe('kosice');
    expect(resolveCityKey({ env: { CITY: 'Poprad' }, file: { CITY: 'kosice' } }, warn)).toBe('poprad');
    expect(resolveCityKey({ cli: 'mikulas', env: { CITY: 'poprad' }, file: { CITY: 'kosice' } }, warn)).toBe('mikulas');
  });
  it('сміття у файлі — попередження і типове місто', () => {
    warns.length = 0;
    expect(resolveCityKey({ env: {}, file: { CITY: 'wien' } }, warn)).toBe('poprad');
    expect(warns.join()).toContain('wien');
  });
});

describe('SONNET_MODEL_ID', () => {
  it('не задано → undefined; ID → як є; сміття → попередження й undefined', () => {
    const warn = vi.fn();
    expect(resolveSonnetId({}, warn)).toBeUndefined();
    expect(resolveSonnetId({ SONNET_MODEL_ID: '' }, warn)).toBeUndefined();
    expect(resolveSonnetId({ SONNET_MODEL_ID: 'claude-sonnet-5-6' }, warn)).toBe('claude-sonnet-5-6');
    expect(warn).not.toHaveBeenCalled();
    expect(resolveSonnetId({ SONNET_MODEL_ID: '5.6' }, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});
