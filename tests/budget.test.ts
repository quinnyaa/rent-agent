import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildTextPrompt } from '../src/analyze/index.ts';
import { CITIES, withBudget } from '../src/cities.ts';
import { budgetKey, readSettingsFile, resolveBudget } from '../src/settings.ts';

describe('resolveBudget', () => {
  it('у кожного міста свій ключ; не задано → undefined', () => {
    const file = { BUDGET_POPRAD: '950', BUDGET_KOSICE: '1100' };
    expect(resolveBudget('poprad', file)).toBe(950);
    expect(resolveBudget('kosice', file)).toBe(1100);
    expect(resolveBudget('presov', file)).toBeUndefined();
  });
  it('сміття й числа поза межами → попередження і undefined', () => {
    for (const bad of ['abc', '99', '10001', '7e2', '800.5', '-800']) {
      const warn = vi.fn();
      expect(resolveBudget('poprad', { BUDGET_POPRAD: bad }, warn)).toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
    }
  });
});

describe('withBudget', () => {
  it.each(Object.values(CITIES))('$key: змінює лише верхню межу в усіх джерелах', (city) => {
    const before = structuredClone(city);
    const c = withBudget(city, 1234);
    expect(c.bazosQuery).toBe(city.bazosQuery.replace(/cenado=\d+/, 'cenado=1234'));
    expect(c.nehnutelnostiPath).toBe(city.nehnutelnostiPath?.replace(/priceTo=\d+/, 'priceTo=1234'));
    expect(c.zoznamrealitQuery).toBe(city.zoznamrealitQuery?.replace(/cenado-\d+/, 'cenado-1234'));
    expect(city).toEqual(before);
  });
  it('нижня межа, не менша за бюджет, прибирається', () => {
    expect(withBudget(CITIES.kosice, 400).bazosQuery).toContain('&cenaod=&cenado=400&');
    expect(withBudget(CITIES.poprad, 250).nehnutelnostiPath).toMatch(/&priceTo=250$/);
    expect(withBudget(CITIES.poprad, 250).zoznamrealitQuery).toMatch(/typ-prenajom\|cenado-250$/);
  });
  it('без priceTo у шляху — додається', () => {
    expect(withBudget({ ...CITIES.poprad, nehnutelnostiPath: '/x?categories=1' }, 500).nehnutelnostiPath).toBe('/x?categories=1&priceTo=500');
  });
});

it('бюджет потрапляє в критерії промпту', () => {
  const l = { source: 'bazos', id: '1', url: 'u', title: 'T', price: 1, priceText: '1 €', location: '', date: null, description: 'O', photoUrls: [] };
  expect(buildTextPrompt(l, undefined, 'Košice', '', 1234)).toContain('Rent up to €1234');
  expect(buildTextPrompt(l)).toContain('Rent up to €800');
});

describe('schedule.sh budget', () => {
  // Копія скрипта в тимчасовій папці: settings.env проєкту не зачіпається
  const dir = mkdtempSync(join(tmpdir(), 'rent-budget-'));
  for (const d of ['scripts', 'src']) mkdirSync(join(dir, d));
  cpSync('scripts/schedule.sh', join(dir, 'scripts/schedule.sh'));
  cpSync('src/cities.ts', join(dir, 'src/cities.ts'));
  const run = (...args: string[]) => execFileSync('/bin/bash', [join(dir, 'scripts/schedule.sh'), 'budget', ...args], { encoding: 'utf-8', stdio: 'pipe' });
  const file = () => readSettingsFile(join(dir, 'data/settings.env'));

  it('пише окремо для кожного міста, default прибирає, сміття відхиляє', () => {
    for (const key of Object.keys(CITIES)) {
      expect(run(key)).toContain(`до ${CITIES[key].bazosQuery.match(/cenado=(\d+)/)![1]} €`);
      run(key, '950');
      expect(file()[budgetKey(key)]).toBe('950');
    }
    run('kosice', '1\u00a0200 €');
    expect(file()).toMatchObject({ BUDGET_KOSICE: '1200', BUDGET_POPRAD: '950' });
    for (const bad of ['abc', '50', '10001', '0950', '800.5']) expect(() => run('poprad', bad)).toThrow();
    expect(() => run('wien', '900')).toThrow();
    run('poprad', 'default');
    expect(file().BUDGET_POPRAD).toBeUndefined();
    expect(readFileSync(join(dir, 'data/settings.env'), 'utf-8')).not.toContain('POPRAD');
  });
});
