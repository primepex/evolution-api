type TestFn = () => Promise<void> | void;
type Hook = () => Promise<void> | void;

const tests: { name: string; fn: TestFn }[] = [];
const beforeEachHooks: Hook[] = [];

export function test(name: string, fn: TestFn): void {
  tests.push({ name, fn });
}

export function beforeEach(fn: Hook): void {
  beforeEachHooks.push(fn);
}

export async function runAll(): Promise<void> {
  let passed = 0;
  let failed = 0;
  const failures: { name: string; error: unknown }[] = [];

  for (const { name, fn } of tests) {
    try {
      for (const hook of beforeEachHooks) await hook();
      await fn();
      console.log('  \u2713', name);
      passed++;
    } catch (error) {
      console.log('  \u2717', name);
      failures.push({ name, error });
      failed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  for (const { name, error } of failures) {
    console.log(`\n--- FAIL: ${name} ---`);
    console.error(error);
  }
  if (failed > 0) process.exit(1);
}
