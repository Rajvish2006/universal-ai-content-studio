import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackgroundTask } from '../server/services/backgroundTask.ts';
import { resolveServerPort } from '../server/config.ts';

test('background ticks share the active run and can run again afterward', async () => {
  let release!: () => void;
  let calls = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const run = createBackgroundTask('test', async () => { calls++; await gate; });
  const first = run();
  assert.equal(run(), first);
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  await first;
  await run();
  assert.equal(calls, 2);
});

test('background failures are reported and later ticks still run', async () => {
  const errors: unknown[] = [];
  let calls = 0;
  const run = createBackgroundTask('test', async () => {
    if (++calls === 1) throw new Error('temporary');
  }, (_name, error) => { errors.push(error); });
  await run();
  await run();
  assert.equal(calls, 2);
  assert.equal(errors.length, 1);
});

test('server port defaults to AI Studio port and accepts hosted ports', () => {
  assert.equal(resolveServerPort(undefined), 3000);
  assert.equal(resolveServerPort('8080'), 8080);
  for (const value of ['0', '65536', 'abc', '3.5']) {
    assert.throws(() => resolveServerPort(value));
  }
});
