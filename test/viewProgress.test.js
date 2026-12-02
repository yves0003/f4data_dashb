const assert = require("node:assert/strict");
const test = require("node:test");
const { ViewProgress } = require("../out/viewProgress");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createProgress(graceMs = 20) {
  const shown = [];
  const progress = new ViewProgress((done) => {
    const entry = { finished: false };
    shown.push(entry);
    done.then(() => { entry.finished = true; });
  }, graceMs);
  return { progress, shown };
}

test("one loader covers overlapping and back-to-back tasks until the last one ends", async () => {
  const { progress, shown } = createProgress();
  const list = deferred();
  const firstCheck = deferred();
  const slowCheck = deferred();

  progress.track(list.promise);
  progress.track(firstCheck.promise);
  list.resolve();
  firstCheck.resolve();
  await Promise.resolve();
  progress.track(slowCheck.promise);
  await wait(40);
  assert.equal(shown.length, 1, "a task starting right after another keeps the same loader");
  assert.equal(shown[0].finished, false, "still active while the slow check runs");

  slowCheck.resolve();
  await wait(5);
  assert.equal(shown[0].finished, false, "kept during the grace period");
  await wait(40);
  assert.equal(shown[0].finished, true);
  assert.equal(progress.isActive, false);
});

test("a failed task also ends the loader, and later work starts a new one", async () => {
  const { progress, shown } = createProgress(5);
  await assert.rejects(progress.run(async () => { throw new Error("boom"); }), /boom/);
  await assert.rejects(progress.run(() => { throw new Error("sync boom"); }), /sync boom/);
  await wait(20);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].finished, true);

  assert.equal(await progress.run(async () => 42), 42);
  await wait(20);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].finished, true);
});

test("dispose ends an active loader", async () => {
  const { progress, shown } = createProgress();
  progress.track(new Promise(() => {}));
  progress.dispose();
  await Promise.resolve();
  assert.equal(shown[0].finished, true);
});
