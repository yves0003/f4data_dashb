const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");
const vm = require("node:vm");

function loadWebviewModule() {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    return request === "vscode" ? {} : originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../out/dashboardWebview");
  } finally {
    Module._load = originalLoad;
  }
}

const { readDashboardRestoreState, restoreBootstrapScript } = loadWebviewModule();

/** Objects created inside the vm sandbox have other prototypes; compare their content only. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** Runs the injected script in a fake webview page, then the dashboard's own script. */
function runInWebview(dashboardPath, savedState, dashboardScript) {
  const host = { state: savedState, acquireCalls: 0, posted: [] };
  const window = {
    acquireVsCodeApi() {
      host.acquireCalls++;
      if (host.acquireCalls > 1) {
        throw new Error("An instance of the VS Code API has already been acquired");
      }
      return {
        postMessage: (message) => host.posted.push(message),
        getState: () => host.state,
        setState: (state) => { host.state = state; return state; }
      };
    }
  };
  const context = vm.createContext({ window, result: undefined });
  vm.runInContext(restoreBootstrapScript(dashboardPath), context);
  vm.runInContext(dashboardScript, context);
  return { host, result: context.result };
}

test("the injected script records the dashboard path for restoring the tab", () => {
  const { host } = runInWebview("/dashboards/sales", undefined, "");

  assert.equal(readDashboardRestoreState(host.state), "/dashboards/sales");
  assert.equal(host.acquireCalls, 1);
});

test("the dashboard can still acquire the API, more than once, and use it normally", () => {
  const { host, result } = runInWebview("/d", undefined, `
    const first = window.acquireVsCodeApi();
    const second = window.acquireVsCodeApi();
    first.postMessage({ command: "ready" });
    result = { same: first === second, initialState: first.getState() };
  `);

  assert.equal(result.same, true);
  assert.equal(result.initialState, undefined, "the dashboard does not see the extension's marker");
  assert.deepEqual(plain(host.posted), [{ command: "ready" }]);
});

test("the dashboard's own state is kept next to the marker and survives a reload", () => {
  const firstLoad = runInWebview("/d", undefined, `
    window.acquireVsCodeApi().setState({ filter: "2026" });
  `);
  assert.equal(readDashboardRestoreState(firstLoad.host.state), "/d");

  const reload = runInWebview("/d", firstLoad.host.state, `
    result = window.acquireVsCodeApi().getState();
  `);
  assert.deepEqual(plain(reload.result), { filter: "2026" });
  assert.equal(readDashboardRestoreState(reload.host.state), "/d");
});

test("a dashboard path cannot break out of the injected script", () => {
  const script = restoreBootstrapScript("/evil</script><script>alert(1)</script>");
  assert.equal(script.includes("</script>"), false);
  const { host } = runInWebview("/evil</script><script>alert(1)</script>", undefined, "");
  assert.equal(readDashboardRestoreState(host.state), "/evil</script><script>alert(1)</script>");
});

test("missing or foreign webview state does not identify a dashboard", () => {
  for (const state of [undefined, null, "text", {}, { filter: 1 }, { __f4datadashbRestore: {} },
    { __f4datadashbRestore: { dashboardPath: "" } }, { __f4datadashbRestore: { dashboardPath: 3 } }]) {
    assert.equal(readDashboardRestoreState(state), undefined, JSON.stringify(state));
  }
});
