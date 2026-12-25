import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Db } from '../src/db.ts';

const ROOT = new URL('../', import.meta.url).pathname;

describe('перервані прогони (баг 12)', () => {
  it('старі прогони без finished_at позначаються, завершені й поточний — ні', () => {
    const db = new Db(':memory:');
    db.finishRun(db.startRun(), { seen: 1, newCount: 0, matched: 0 });
    db.startRun();
    expect(db.markInterrupted()).toBe(1);
    db.startRun();
    expect(db.runStatsSince('2000-01-01')).toMatchObject({ runs: 3, errors: 1 });
    db.close();
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('%s: прогін закрито з причиною, lock знято, попередній завислий позначено', async (signal) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'rent-sig-'));
    const seed = new Db(join(dataDir, 'rent.db'));
    seed.startRun();
    seed.close();
    // Мережа, що ніколи не відповідає: прогін висить на пошуку, жодних реальних запитів
    const stub = join(dataDir, 'stub.mjs');
    writeFileSync(stub, 'globalThis.fetch = () => new Promise(() => {}); setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', stub, 'src/run.ts', '--dry-run', '--limit', '0'], {
      cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, RUN_TRIGGER: '' },
    });
    const code = await new Promise((resolve) => {
      child.stdout.on('data', (d) => String(d).includes('старт:') && child.kill(signal));
      child.on('close', resolve);
    });
    expect(code).toBe(130);
    expect(existsSync(join(dataDir, 'run.lock'))).toBe(false);
    const db = new DatabaseSync(join(dataDir, 'rent.db'));
    const runs = db.prepare('SELECT finished_at, error FROM runs ORDER BY id').all();
    db.close();
    expect(runs).toEqual([
      { finished_at: expect.any(String), error: 'перервано' },
      { finished_at: expect.any(String), error: `перервано (${signal})` },
    ]);
  }, 20_000);
});
