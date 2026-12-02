const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  InvalidDashboardTracker,
  readStoredDashboards
} = require("../out/dashboardService");

function createDashboard(root, name) {
  const dashboardPath = path.join(root, name);
  fs.mkdirSync(path.join(dashboardPath, "data"), { recursive: true });
  fs.mkdirSync(path.join(dashboardPath, "vue"), { recursive: true });
  fs.writeFileSync(path.join(dashboardPath, "package.json"), JSON.stringify({ displayName: name }));
  fs.writeFileSync(path.join(dashboardPath, "vue", "index.html"), "");
  return dashboardPath;
}

function createInvalidDashboard(root, name) {
  const dashboardPath = path.join(root, name);
  fs.mkdirSync(dashboardPath, { recursive: true });
  return dashboardPath;
}

/** Makes fs.promises.stat hang for one path, like an unresponsive network share. */
function hangStatFor(hungPath) {
  const originalStat = fs.promises.stat;
  let calls = 0;
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  fs.promises.stat = async function (target, ...rest) {
    if (path.resolve(String(target)) === hungPath) {
      calls++;
      await released;
    }
    return originalStat.call(this, target, ...rest);
  };
  return {
    calls: () => calls,
    release,
    restore: () => {
      release();
      fs.promises.stat = originalStat;
    }
  };
}

function withTempRoot(prefix, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve(run(root)).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

function loadTreeModule() {
  class EventEmitter {
    listeners = new Set();
    event = (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    fire(value) {
      for (const listener of this.listeners) {
        listener(value);
      }
    }
    dispose() {
      this.listeners.clear();
    }
  }
  class TreeItem {
    constructor(label) {
      this.label = label;
    }
  }
  class ThemeIcon {
    constructor(id) {
      this.id = id;
    }
  }
  const vscode = {
    EventEmitter,
    TreeItem,
    ThemeIcon,
    TreeItemCollapsibleState: { None: 0 },
    window: { showErrorMessage() {} }
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    return request === "vscode" ? vscode : originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../out/dashboardTree");
  } finally {
    Module._load = originalLoad;
  }
}

function memento(initial) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: (key, fallback) => values.has(key) ? values.get(key) : fallback,
    update: async (key, value) => { values.set(key, value); }
  };
}

test("a slow dashboard folder times out without delaying the others", () =>
  withTempRoot("f4data-refresh-timeout-", async (root) => {
    const fastPath = createDashboard(root, "fast");
    const slowPath = createDashboard(root, "slow");
    const hung = hangStatFor(slowPath);
    try {
      const startedAt = Date.now();
      const result = await readStoredDashboards([slowPath, fastPath], { timeoutMs: 50 });

      assert.ok(Date.now() - startedAt < 2_000);
      assert.deepEqual(result.dashboards.map((dashboard) => dashboard.path), [fastPath]);
      assert.deepEqual(result.unavailablePaths, [slowPath]);
      assert.deepEqual(result.retainedPaths, [slowPath, fastPath]);
      assert.equal(result.invalidCount, 0);

      await readStoredDashboards([slowPath], { timeoutMs: 50 });
      assert.equal(hung.calls(), 1, "a read still blocked on the same folder is reused, not repeated");
    } finally {
      hung.restore();
    }
  }));

test("the invalid tracker confirms only after several checks over the minimum duration", () => {
  const tracker = new InvalidDashboardTracker(3, 1_000);

  assert.equal(tracker.confirmInvalid("/d", 0), false);
  assert.equal(tracker.confirmInvalid("/d", 100), false);
  assert.equal(tracker.confirmInvalid("/d", 200), false, "three checks, but not long enough");
  assert.equal(tracker.confirmInvalid("/d", 1_000), true);

  assert.equal(tracker.confirmInvalid("/e", 0), false);
  assert.equal(tracker.confirmInvalid("/e", 5_000), false, "long enough, but only two checks");
  tracker.clear("/e");
  assert.equal(tracker.confirmInvalid("/e", 6_000), false, "a valid result restarts the count");
});

test("an invalid stored dashboard is kept as unavailable until confirmed", () =>
  withTempRoot("f4data-refresh-invalid-", async (root) => {
    const invalidPath = createInvalidDashboard(root, "half-mounted");
    const tracker = new InvalidDashboardTracker(2, 1_000);

    const first = await readStoredDashboards([invalidPath], { invalidTracker: tracker, now: 0 });
    assert.deepEqual(first.retainedPaths, [invalidPath]);
    assert.deepEqual(first.unavailablePaths, [invalidPath]);
    assert.equal(first.invalidCount, 0);

    const confirmed = await readStoredDashboards([invalidPath], { invalidTracker: tracker, now: 1_000 });
    assert.deepEqual(confirmed.retainedPaths, []);
    assert.equal(confirmed.invalidCount, 1);
  }));

test("the tree does not drop a dashboard that is invalid on a single refresh", () =>
  withTempRoot("f4data-refresh-tree-invalid-", async (root) => {
    const { DashboardTreeProvider } = loadTreeModule();
    const invalidPath = createInvalidDashboard(root, "half-mounted");
    const state = memento({ dashboards: [invalidPath], favoriteDashboards: [invalidPath] });
    const provider = new DashboardTreeProvider(state, "en");
    try {
      const result = await provider.refresh();

      assert.equal(result.invalidCount, 0);
      assert.deepEqual(state.values.get("dashboards"), [invalidPath]);
      assert.deepEqual(state.values.get("favoriteDashboards"), [invalidPath]);
      assert.ok(provider.getChildren().some((item) => item.contextValue === "f4datadashb.dashboardUnavailable"));
    } finally {
      provider.dispose();
    }
  }));

test("a forced refresh is not blocked by a slow refresh, and the slow one is discarded", () =>
  withTempRoot("f4data-refresh-force-", async (root) => {
    const { DashboardTreeProvider } = loadTreeModule();
    const fastPath = createDashboard(root, "fast");
    const slowPath = createDashboard(root, "slow");
    const state = memento({ dashboards: [slowPath], favoriteDashboards: [] });
    const provider = new DashboardTreeProvider(state, "en");
    const hung = hangStatFor(slowPath);
    try {
      const slowRefresh = provider.refresh();
      const shared = provider.refresh();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(hung.calls(), 1, "unforced calls share the load in progress");

      state.values.set("dashboards", [fastPath]);
      const forced = await provider.refresh({ force: true });
      assert.deepEqual(forced.dashboards.map((dashboard) => dashboard.path), [fastPath]);
      assert.deepEqual(
        provider.getChildren().map((item) => item.dashboard?.path).filter(Boolean),
        [fastPath]
      );

      hung.release();
      for (const superseded of await Promise.all([slowRefresh, shared])) {
        assert.deepEqual(superseded.dashboards.map((dashboard) => dashboard.path), [fastPath]);
      }
      assert.deepEqual(state.values.get("dashboards"), [fastPath], "the stale load must not overwrite the list");
    } finally {
      hung.restore();
      provider.dispose();
    }
  }));

test("a load that finishes after dispose does not schedule more retries", () =>
  withTempRoot("f4data-refresh-dispose-", async (root) => {
    const { DashboardTreeProvider } = loadTreeModule();
    const offlinePath = path.join(root, "offline");
    const state = memento({ dashboards: [offlinePath], favoriteDashboards: [] });
    const provider = new DashboardTreeProvider(state, "en");
    const hung = hangStatFor(offlinePath);
    try {
      const refresh = provider.refresh();
      provider.dispose();
      hung.release();
      const result = await refresh;

      assert.equal(result.unavailableCount, 1);
      assert.equal(provider.retryTimer, undefined);
    } finally {
      hung.restore();
    }
  }));

test("the tree is refreshed only when what it shows changes", () =>
  withTempRoot("f4data-refresh-events-", async (root) => {
    const { DashboardTreeProvider } = loadTreeModule();
    const dashboardPath = createDashboard(root, "sales");
    const otherPath = createDashboard(root, "stock");
    const state = memento({ dashboards: [dashboardPath, otherPath], favoriteDashboards: [] });
    const provider = new DashboardTreeProvider(state, "en");
    let events = 0;
    provider.onDidChangeTreeData(() => { events++; });
    try {
      await provider.refresh();
      assert.equal(events, 1, "first load");

      await provider.refresh({ force: true });
      await provider.refresh({ force: true });
      assert.equal(events, 1, "reloading an unchanged list does not refresh the view");

      provider.setCopyStates(new Map([
        [dashboardPath, { hasData: true, hasCopy: false }],
        [otherPath, { hasData: true, hasCopy: true, label: "up to date" }]
      ]));
      assert.equal(events, 2, "all copy indicators are applied with a single refresh");

      provider.setCopyStates(new Map([
        [dashboardPath, { hasData: true, hasCopy: false }],
        [otherPath, { hasData: true, hasCopy: true, label: "up to date" }]
      ]));
      assert.equal(events, 2, "identical indicators do not refresh the view");

      await provider.toggleFavorite(dashboardPath);
      assert.equal(events, 3);
    } finally {
      provider.dispose();
    }
  }));

test("dashboard items have stable ids, distinct between the main and favorites views", () => {
  const { DashboardTreeItem } = loadTreeModule();
  const dashboard = { path: "/dashboards/sales", displayName: "Sales", description: "" };

  assert.equal(new DashboardTreeItem(dashboard, "en", false).id, "dashboard:/dashboards/sales");
  assert.equal(new DashboardTreeItem(dashboard, "en", true, true).id, "favorite:/dashboards/sales");
});

test("loading the extension modules does not load DuckDB's native library", () => {
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}@duckdb${path.sep}`)) {
      delete require.cache[key];
    }
  }
  require("../out/duckdbService");
  require("../out/localCopyService");
  assert.equal(
    Object.keys(require.cache).some((key) => key.includes(`${path.sep}@duckdb${path.sep}`)),
    false
  );
});
