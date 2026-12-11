/* eslint-env jest */
/**
 * Юнит-тесты идут без базы (jest.config.js, src/tests/no-database.js).
 *
 * Отвечает сам jest, дочерним процессом на настоящей настройке: какие файлы в
 * каком проекте, есть ли у проекта общая очистка базы (globalSetup.js) и
 * краснеет ли проба, которая к базе обращается.
 *
 * Базы этот файл не касается и тогда, когда то, что он стережёт, сломано: у
 * дочернего jest имя базы не тестовое — globalSetup.js с таким отказывается, —
 * а порт закрыт и по настройкам сервера, и по умолчанию самой библиотеки pg.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { runScript } from '../utils/runScript.js';

const TESTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_DIR = resolve(TESTS_DIR, '..', '..');
const JEST_BIN = join(BACKEND_DIR, 'node_modules', 'jest', 'bin', 'jest.js');

/** Несколько запусков jest подряд, у каждого свой предел (runScript). */
const JEST_RUNS_TIMEOUT_MS = 240000;

const runJest = (...args) => runScript(JEST_BIN, args, {
  cwd: BACKEND_DIR,
  env: {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --experimental-vm-modules`.trim(),
    DB_HOST: '127.0.0.1',
    DB_PORT: '1',
    DB_NAME: 'nowhere',
    PGHOST: '127.0.0.1',
    PGPORT: '1',
  },
});

describe('jest.config.js', () => {
  /** Путь от src/tests с прямыми слэшами. */
  const shown = (file) => relative(TESTS_DIR, file).split('\\').join('/');

  let unit; // файлы тестов на диске: src/tests/unit
  let rest; // и все остальные
  let runs; // файл → общие подготовки каждого проекта, в котором он идёт

  beforeAll(() => {
    const onDisk = readdirSync(TESTS_DIR, { recursive: true })
      .map((file) => shown(join(TESTS_DIR, file)))
      .filter((file) => /\.(test|spec)\.js$/.test(file));
    unit = onDisk.filter((file) => file.startsWith('unit/'));
    rest = onDisk.filter((file) => !file.startsWith('unit/'));

    runs = new Map(onDisk.map((file) => [file, []]));
    const { globalConfig, configs } = JSON.parse(runJest('--showConfig').stdout);
    for (const { displayName, globalSetup } of configs) {
      const setups = [globalConfig.globalSetup, globalSetup].filter(Boolean).map(shown);
      const only = displayName ? ['--selectProjects', displayName.name] : [];
      runJest('--listTests', ...only).stdout.split(/\r?\n/)
        .filter((line) => /\.(test|spec)\.js$/.test(line))
        .forEach((file) => runs.get(shown(file)).push(setups));
    }
  }, JEST_RUNS_TIMEOUT_MS);

  test('каждый файл тестов идёт, и только в одном проекте', () => {
    expect(unit.length).toBeGreaterThan(0);
    expect(rest.length).toBeGreaterThan(0);
    expect({
      lost: [...runs.keys()].filter((file) => runs.get(file).length === 0),
      twice: [...runs.keys()].filter((file) => runs.get(file).length > 1),
    }).toEqual({ lost: [], twice: [] });
  });

  test('файлы src/tests/unit — без общей очистки базы', () => {
    expect(unit.filter((file) => runs.get(file).flat().length > 0)).toEqual([]);
  });

  test('все остальные — с ней', () => {
    expect(rest.filter((file) => !runs.get(file).flat().includes('globalSetup.js'))).toEqual([]);
  });
});

describe('no-database.js', () => {
  const REFUSAL = 'обратился к базе';
  const PROBE = `
    import { spawnSync } from 'child_process';
    import pg from 'pg';
    import pool from '../../src/config/database.js';

    test('пул сервера', async () => { await pool.query('SELECT 1').catch(() => {}); });
    test('следующий', () => {});
    test('свой клиент', async () => { await new pg.Client().connect().catch(() => {}); });
    test('свой пул', async () => { await new pg.Pool().query('SELECT 1').catch(() => {}); });
    test('дочерний процесс', () => {
      const script = "import pg from 'pg'; for (const host of [process.env.DB_HOST, undefined]) "
        + "await new pg.Client({ host }).connect().catch((error) => console.log(error.message));";
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env }, encoding: 'utf8', timeout: 20000,
      });
      throw new Error(run.stdout + run.stderr);
    });
  `;
  const LATE_PROBE = `
    import pool from '../../src/config/database.js';

    test('последний', () => { setTimeout(() => pool.query('SELECT 1').catch(() => {}), 20); });
  `;

  let dir;
  let outcome; // название пробы → её итог
  let lateFile; // итог файла, чьё обращение пережило последний тест

  beforeAll(() => {
    mkdirSync(join(BACKEND_DIR, 'tmp'), { recursive: true });
    dir = mkdtempSync(join(BACKEND_DIR, 'tmp', 'no-database-'));
    writeFileSync(join(dir, 'probe.test.js'), PROBE);
    writeFileSync(join(dir, 'late.test.js'), LATE_PROBE);

    // Проект unit как он есть; другие у него только файлы.
    const result = join(dir, 'result.json');
    const run = runJest(
      '--selectProjects', 'unit',
      '--testMatch', `**/${relative(BACKEND_DIR, dir).split('\\').join('/')}/*.test.js`,
      '--testPathIgnorePatterns', '/node_modules/',
      '--json', '--outputFile', result,
    );
    let files;
    try {
      files = JSON.parse(readFileSync(result, 'utf8')).testResults;
    } catch {
      throw new Error(`Пробы не запустились:\n${run.stdout}${run.stderr}`);
    }
    lateFile = files.find(({ name }) => name.endsWith('late.test.js'));
    outcome = Object.fromEntries(files.flatMap(({ assertionResults }) => assertionResults)
      .map(({ title, status, failureMessages }) => [title, { status, text: failureMessages.join('\n') }]));
  }, JEST_RUNS_TIMEOUT_MS);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    ['через пул сервера', 'пул сервера'],
    ['своим клиентом pg без адреса', 'свой клиент'],
    ['своим пулом pg без адреса', 'свой пул'],
  ])('обращение к базе %s роняет тест и тогда, когда код отказ проглотил', (_way, probe) => {
    expect(outcome[probe]).toEqual({ status: 'failed', text: expect.stringContaining(REFUSAL) });
  });

  test('следующий тест оно не роняет', () => {
    expect(outcome['следующий']).toEqual({ status: 'passed', text: '' });
  });

  test('обращение после последнего теста роняет файл', () => {
    expect(lateFile.message).toContain(REFUSAL);
    expect(lateFile.status).toBe('failed');
  });

  test('дочерний процесс с окружением теста не находит базы — ни по настройкам, ни по умолчанию pg', () => {
    expect(outcome['дочерний процесс'].text.match(/connect ENOENT \/unit-tests-run-without-the-database/g))
      .toHaveLength(2);
  });
});
