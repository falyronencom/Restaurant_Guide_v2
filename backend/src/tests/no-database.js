/* eslint-env jest */
/**
 * Per-file guard of the `unit` project (jest.config.js): its tests run without
 * the database, so a run of unit files alone leaves the shared test database as
 * it is. A test that does go there fails, whether or not the code under test
 * swallows the refusal: a fire-and-forget write logs the error and goes on.
 *
 * Runs after setup.js, which has loaded config/database.js: the pool closed
 * here is the one the code under test gets.
 */

import pool from '../config/database.js';

// What does not go through that pool — a client of its own, the module loaded
// again after jest.resetModules(), a child process started with `process.env` —
// gets a socket path that does not exist: refused at once, and the name is in
// the error. A child started without `env` is not reached: node gives it the
// environment of jest itself, not the copy this file changes.
process.env.DB_HOST = '/unit-tests-run-without-the-database';

let reached = null;

// pool.query() asks for its connection here too, with a callback.
pool.connect = (callback) => {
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
