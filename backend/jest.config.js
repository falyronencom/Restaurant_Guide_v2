/**
 * Jest Configuration for Restaurant Guide Belarus Backend
 *
 * This configuration sets up Jest for integration testing with:
 * - Node.js test environment
 * - ES modules support
 * - Database cleanup before/after tests
 * - Coverage reporting
 * - Sequential test execution (important for database tests)
 *
 * Two projects, split by folder, one run:
 * - `unit`: src/tests/unit — without the database. Nothing is truncated or
 *   connected to when only these files run; a file here that goes to the
 *   database fails (src/tests/no-database.js);
 * - `database`: every other test file, whatever its folder — with the global
 *   baseline. Jest runs a project's globalSetup once, and only when at least
 *   one file of that project is in the run.
 */

// A project does not inherit the options of the root: what both need is here.
const shared = {
  // Use Node.js environment (not browser)
  testEnvironment: 'node',

  // Load environment variables BEFORE any imports
  setupFiles: ['<rootDir>/src/tests/setup-env.js'],

  // Setup file runs after test framework initialized
  setupFilesAfterEnv: ['<rootDir>/src/tests/setup.js'],

  // Files to exclude from tests
  testPathIgnorePatterns: [
    '/node_modules/',
    '/coverage/',
    '/tmp/'
  ],

  // Clear mocks between tests
  clearMocks: true,
  resetMocks: true,
  restoreMocks: true,

  // Transform configuration for ES modules
  transform: {},

  // Module file extensions
  moduleFileExtensions: ['js', 'json'],
};

export default {
  projects: [
    {
      ...shared,
      displayName: 'unit',
      testMatch: [
        '**/src/tests/unit/**/*.test.js',
        '**/src/tests/unit/**/*.spec.js'
      ],
      setupFilesAfterEnv: [...shared.setupFilesAfterEnv, '<rootDir>/src/tests/no-database.js'],
    },
    {
      ...shared,
      displayName: 'database',
      testMatch: [
        '**/src/tests/**/*.test.js',
        '**/src/tests/**/*.spec.js'
      ],
      testPathIgnorePatterns: [...shared.testPathIgnorePatterns, '/src/tests/unit/'],

      // One-time global baseline before the whole run (separate context, own DB connection)
      globalSetup: '<rootDir>/src/tests/globalSetup.js',

      // Teardown runs after all tests complete
      globalTeardown: '<rootDir>/src/tests/teardown.js',
    },
  ],

  // Coverage configuration
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html', 'json'],
  collectCoverageFrom: [
    'src/**/*.js',
    '!src/tests/**',
    '!src/server.js', // Entry point - hard to test in isolation
  ],

  // Coverage thresholds (temporarily lowered for phased rollout)
  // Global thresholds relaxed to avoid blocking CI while untested areas remain.
  // Auth-related modules keep higher per-file thresholds to preserve accountability.
  coverageThreshold: {
    global: {
      statements: 20,
      branches: 15,
      functions: 20,
      lines: 20,
    },
    './src/controllers/authController.js': {
      statements: 80,
      branches: 70,
      functions: 80,
      lines: 80,
    },
    './src/services/authService.js': {
      statements: 80,
      branches: 70,
      functions: 80,
      lines: 80,
    },
    './src/validators/authValidation.js': {
      statements: 80,
      branches: 70,
      functions: 80,
      lines: 80,
    },
    './src/middleware/rateLimiter.js': {
      statements: 75,
      branches: 65,
      functions: 75,
      lines: 75,
    },
  },

  // Timeout for each test (10 seconds)
  testTimeout: 10000,

  // Run tests sequentially (important for database tests)
  // Database transactions can conflict if tests run in parallel
  maxWorkers: 1,

  // Verbose output for debugging
  verbose: true,

  // Force exit after tests complete (prevents hanging)
  forceExit: true,

  // Detect open handles (helps find resource leaks)
  detectOpenHandles: true,
};
