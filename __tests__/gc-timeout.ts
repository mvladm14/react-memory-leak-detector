// Runs before each gc test file, once Jest's globals exist (jest
// `setupFilesAfterEnv` for the "gc" project).
//
// These tests force full garbage collections, each of which can take a second
// while other workers do the same. A verdict may need a dozen; Jest's 5 s
// default isn't a sign of anything being wrong.
jest.setTimeout(60_000);
