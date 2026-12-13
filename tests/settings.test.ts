import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { pickModel, readSettingsFile, resolveModels, settingsFile } from '../src/settings.ts';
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

describe('analyzeText бере модель з налаштувань', () => {
  const argsFile = join(dir, 'args');
  let analyze: typeof import('../src/analyze/index.ts');

  beforeAll(async () => {
    process.env.CLAUDE_BIN = new URL('./bin/fake-claude.mjs', import.meta.url).pathname;
    process.env.FAKE_CLAUDE_LOG = join(dir, 'log');
    process.env.FAKE_CLAUDE_REPLY = 'text';
    process.env.FAKE_CLAUDE_ARGS = argsFile;
    analyze = await import('../src/analyze/index.ts');
  });

  it('передає в CLI модель тексту і effort max', async () => {
    const listing: Listing = {
      source: 'bazos', id: '1', url: 'https://reality.bazos.sk/inzerat/1/x.php', title: 'Byt', price: 500,
      priceText: '500 €', location: 'Poprad', date: null, description: 'Pekný byt', photoUrls: [],
    };
    const models = resolveModels({ env: {}, file: { TEXT_MODEL: 'opus' } }, () => {});
    const r = await analyze.analyzeText(listing, undefined, 'Poprad', models.text);
    expect(r.verdict).toBe('maybe');
    const args = JSON.parse(readFileSync(argsFile, 'utf-8').trim().split('\n').at(-1)!) as string[];
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
    expect(args[args.indexOf('--effort') + 1]).toBe('max');
  });
});
