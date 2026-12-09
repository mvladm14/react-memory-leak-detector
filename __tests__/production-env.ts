// Imported FIRST by the production suites (production*.gc.ts): React picks its
// production or development build from NODE_ENV when it is first required.
// Jest gives each test file its own `process.env`, so this stays in that file.
process.env.NODE_ENV = "production";
