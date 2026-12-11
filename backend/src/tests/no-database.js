/* eslint-env jest */
/**
 * Per-file guard of the `unit` project (jest.config.js): its tests run without
 * the database, so a run of unit files alone leaves the shared test database as
 * it is. A test that does go there fails, whether or not the code under test
 * swallows the refusal: a fire-and-forget write logs the error and goes on.
 *
 * The pg library itself is closed, and with it the server's pool and any client
 * or pool of the test's own. jest loads the library anew for every test file:
 * the files of the `database` project get it open.
 *
 * Not caught:
 * - a child process has a library of its own. With `process.env` passed to it,
 *   it gets an address that does not exist (below); without, it gets the
 *   environment of jest itself, not the copy this file changes, and may reach
 *   the database;
 * - a call made after the file has ended: refused, but no test is left to fail;
 * - the library loaded once more after jest.resetModules() is open again, with
 *   the same address that does not exist unless the caller names one.
 */

import pg from 'pg';
import { fakePostgresPorts } from './utils/fakePostgresTls.js';

// The server's settings (config/database.js) and the library's own default.
const NOWHERE = '/unit-tests-run-without-the-database';
process.env.DB_HOST = NOWHERE;
process.env.PGHOST = NOWHERE;

let reached = null;

const { connect } = pg.Client.prototype;

// A pool connects through its clients, with a callback.
pg.Client.prototype.connect = function refuse(callback) {
  // The stand-in a test has started itself (utils/fakePostgresTls.js).
  if (fakePostgresPorts.has(this.port)) return connect.call(this, callback);

  const error = new Error(
    'Тест из src/tests/unit обратился к базе, а эти тесты идут без неё (src/tests/no-database.js). '
    + 'Подмени модуль, который к ней ходит (jest.unstable_mockModule), или перенеси тест в src/tests/integration.',
  );
  reached ??= error;
  if (typeof callback !== 'function') return Promise.reject(error);
  callback(error);
  return undefined;
};

const failIfReached = () => {
  const error = reached;
  reached = null;
  if (error) throw error;
};

afterEach(failIfReached);
// What outlives the last test: setup.js waits for it first.
afterAll(failIfReached);
