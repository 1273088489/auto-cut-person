import assert from "node:assert/strict";
import test from "node:test";
import { BoundedResourcePool } from "../src/resources.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("bounded resource pool enforces concurrency and aggregate reservations", async () => {
  const pool = new BoundedResourcePool({ maxConcurrency: 2, diskQuotaBytes: 100 });
  const releases = [deferred(), deferred(), deferred()];
  let active = 0;
  let maxActive = 0;
  const started = [];
  const jobs = releases.map((release, index) => pool.run({ reservationBytes: 50 }, async () => {
    started.push(index);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await release.promise;
    active -= 1;
    return index;
  }));
  await waitFor(() => started.length === 2);
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(pool.snapshot(), { active: 2, queued: 1, reservedBytes: 100 });
  releases[0].resolve();
  await waitFor(() => started.length === 3);
  releases[1].resolve();
  releases[2].resolve();
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2]);
  assert.equal(maxActive, 2);
  assert.deepEqual(pool.snapshot(), { active: 0, queued: 0, reservedBytes: 0 });
});

test("queued cancellation never starts and releases its queue entry", async () => {
  const pool = new BoundedResourcePool({ maxConcurrency: 1, diskQuotaBytes: 10 });
  const release = deferred();
  const first = pool.run({ reservationBytes: 10 }, () => release.promise);
  const controller = new AbortController();
  let started = false;
  const second = pool.run({ reservationBytes: 10, signal: controller.signal }, () => { started = true; });
  controller.abort();
  await assert.rejects(second, { name: "AbortError" });
  assert.equal(started, false);
  assert.deepEqual(pool.snapshot(), { active: 1, queued: 0, reservedBytes: 10 });
  release.resolve();
  await first;
});

async function waitFor(predicate) {
  while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
}
