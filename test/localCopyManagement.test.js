const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const realLocalCopyService = require("../out/localCopyService");
const { isUsableUserCopyRecord } = realLocalCopyService;

test("a copy record stays usable after the dashboard is renamed", () => {
  const selectedRoot = path.resolve("/copies");
  const record = {
    selectedRoot,
    targetRoot: path.join(selectedRoot, "Old dashboard name-1234abcd"),
    files: []
  };
  assert.equal(isUsableUserCopyRecord(record), true);
});

test("damaged or unsafe copy records are not usable", () => {
  const selectedRoot = path.resolve("/copies");
  const cases = [
    undefined,
    null,
    "text",
    {},
    { selectedRoot, files: [] },
    { targetRoot: path.join(selectedRoot, "copy"), files: [] },
    { selectedRoot, targetRoot: path.join(selectedRoot, "copy") },
    { selectedRoot, targetRoot: path.join(selectedRoot, "copy"), files: {} },
    { selectedRoot, targetRoot: path.join(selectedRoot, "nested", "copy"), files: [] },
    { selectedRoot, targetRoot: path.resolve("/elsewhere/copy"), files: [] },
    { selectedRoot, targetRoot: selectedRoot, files: [] },
    { selectedRoot, targetRoot: path.join(selectedRoot, "copy.partial-1234"), files: [] }
  ];
  for (const record of cases) {
    assert.equal(isUsableUserCopyRecord(record), false, JSON.stringify(record));
  }
});

/**
 * Activates the extension with mocked VS Code APIs and returns its registered commands plus the
 * state they act on. `answers` scripts the quick pick and message-box choices, in order.
 */
function activateWithCopy(copyRecord, { answers = [], deleteError, listDashboard = false } = {}) {
  const copyStateUpdates = [];
  const commands = new Map();
  const shownMessages = [];
  const webviewUpdates = [];
  const deletedCopies = [];
  const revealed = [];
  const pendingAnswers = [...answers];
  const nextAnswer = (items) => {
    const answer = pendingAnswers.shift();
    if (typeof answer === "function") {
      return answer(items);
    }
    return answer;
  };
  const copies = { [path.resolve("/dashboard")]: copyRecord };
  const globalState = {
    get: (key, fallback) => key === "userDashboardDataCopies" ? { ...copies } : fallback,
    update: async (key, value) => {
      if (key === "userDashboardDataCopies") {
        for (const existing of Object.keys(copies)) {
          delete copies[existing];
        }
        Object.assign(copies, value);
      }
    }
  };
  class TreeItem {}
  class DashboardTreeProvider {
    copyStates = new Map();
    getChildren() { return this.getItems(); }
    getItems() { return listDashboard ? [item] : []; }
    refresh() { return Promise.resolve({ invalidCount: 0, unavailableCount: 0 }); }
    getCopyState(dashboardPath) { return this.copyStates.get(dashboardPath); }
    setCopyState(dashboardPath, state) { this.setCopyStates(new Map([[dashboardPath, state]])); }
    setCopyStates(states) {
      copyStateUpdates.push(new Map(states));
      for (const [dashboardPath, state] of states) {
        this.copyStates.set(dashboardPath, state);
      }
    }
    dispose() {}
  }
  const item = new TreeItem();
  item.dashboard = { path: path.resolve("/dashboard"), displayName: "Dashboard" };
  class EmptyProvider {
    setSelectedDashboard() {}
    dispose() {}
  }
  const vscode = {
    commands: {
      registerCommand: (id, handler) => {
        commands.set(id, handler);
        return { dispose() {} };
      },
      executeCommand: async (id, uri) => {
        if (id === "revealFileInOS") {
          revealed.push(uri.fsPath);
        }
      }
    },
    env: { language: "en", openExternal: async () => true },
    Uri: { file: (fsPath) => ({ fsPath }) },
    window: {
      createOutputChannel: () => ({ clear() {}, appendLine() {}, show() {}, dispose() {} }),
      withProgress: (_options, task) => task(),
      registerWebviewPanelSerializer: () => ({ dispose() {} }),
      createTreeView: () => ({
        onDidChangeVisibility: () => ({ dispose() {} }),
        onDidChangeSelection: () => ({ dispose() {} })
      }),
      showQuickPick: async (items) => nextAnswer(items),
      showWarningMessage: async (message, ...rest) => {
        shownMessages.push(message);
        return nextAnswer(rest);
      },
      showInformationMessage: async (message, ...rest) => {
        shownMessages.push(message);
        return nextAnswer(rest);
      },
      showErrorMessage: async (message) => {
        shownMessages.push(`error:${message}`);
      }
    },
    workspace: { getConfiguration: () => ({}) }
  };
  const replacements = {
    "./dashboardService": {
      findDashboards: () => [],
      normalizePath: (value) => value,
      readDashboard: () => ({ path: path.resolve("/dashboard"), displayName: "Dashboard" }),
      resolveDashboardEntry: () => ({ entryPath: undefined, declared: undefined })
    },
    "./dashboardTree": {
      DashboardTreeProvider,
      DashboardFavoritesTreeProvider: EmptyProvider,
      DashboardDocumentsTreeProvider: EmptyProvider,
      DashboardTreeItem: TreeItem
    },
    "./dashboardWebview": {
      DashboardWebviewManager: class {
        async updateDataCopy(dashboardPath, override) {
          webviewUpdates.push({ dashboardPath, override });
        }
      },
      describeEntryIssue: () => "",
      readDashboardRestoreState: () => undefined,
      DASHBOARD_WEBVIEW_TYPE: "f4datadashb.dashboard"
    },
    "./duckdbService": {
      DuckDbService: class {
        onDidChangeSessions() { return { dispose() {} }; }
        hasDashboardSession() { return false; }
        dispose() {}
      },
      resolveDashboardDataFiles: () => []
    },
    "./i18n": { translate: (_language, key, ...values) => [key, ...values].join("|") },
    "./localCopyService": {
      ...realLocalCopyService,
      LocalCopyService: class {
        purge() {}
        deleteUserCopy(targetRoot) {
          if (deleteError) {
            throw new Error(deleteError);
          }
          deletedCopies.push(targetRoot);
        }
      },
      readLocalCopyOptions: () => ({ mode: "off" })
    }
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
      return vscode;
    }
    if (Object.prototype.hasOwnProperty.call(replacements, request)) {
      return replacements[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve("../out/extension")];
    require("../out/extension").activate({ globalState, subscriptions: [], extensionUri: {} });
  } finally {
    Module._load = originalLoad;
  }
  return {
    commands,
    copies,
    item,
    shownMessages,
    webviewUpdates,
    deletedCopies,
    revealed,
    pendingAnswers,
    copyStateUpdates
  };
}

const pick = (action) => (items) => items.find((choice) => choice.action === action);

test("unlinking works even when the stored copy record is damaged", async () => {
  const env = activateWithCopy({ targetRoot: 42 }, { answers: [pick("unlink"), undefined] });
  await env.commands.get("f4datadashb.manageDashboardDataCopy")(env.item);

  assert.deepEqual(Object.keys(env.copies), []);
  assert.deepEqual(env.webviewUpdates, [{ dashboardPath: path.resolve("/dashboard"), override: undefined }]);
  assert.deepEqual(env.deletedCopies, []);
  assert.ok(env.shownMessages.some((message) => message.startsWith("localCopyUnlinked")));
});

test("a damaged record does not offer to recreate the copy in place", async () => {
  let offered;
  const env = activateWithCopy({ targetRoot: 42 }, {
    answers: [(items) => { offered = items.map((choice) => choice.action); return undefined; }]
  });
  await env.commands.get("f4datadashb.manageDashboardDataCopy")(env.item);

  assert.deepEqual(offered, ["change", "unlink", "remove"]);
  assert.equal(Object.keys(env.copies).length, 1);
});

test("when deleting the copy fails, the user can unlink it anyway and reveal its folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4data-copy-locked-"));
  const targetRoot = path.join(root, "Dashboard-1234abcd");
  fs.mkdirSync(targetRoot);
  const record = { selectedRoot: root, targetRoot, files: [] };
  const env = activateWithCopy(record, {
    deleteError: "EBUSY: resource busy or locked",
    answers: [
      pick("remove"),
      (actions) => actions.find((action) => action === "removeAction"),
      (actions) => actions.find((action) => action === "unlinkAnyway"),
      (actions) => actions.find((action) => action === "revealCopyFolder")
    ]
  });
  return env.commands.get("f4datadashb.manageDashboardDataCopy")(env.item)
    .then(() => new Promise((resolve) => setImmediate(resolve)))
    .then(() => {
      assert.deepEqual(Object.keys(env.copies), []);
      assert.ok(env.shownMessages.some((message) =>
        message.startsWith("localCopyDeleteFailedQuestion") && message.includes("EBUSY")
      ));
      assert.deepEqual(env.revealed, [targetRoot]);
      assert.ok(fs.existsSync(targetRoot), "unlinking never deletes files");
    })
    .finally(() => fs.rmSync(root, { recursive: true, force: true }));
});

test("cancelling the unlink-anyway prompt keeps the copy configured", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4data-copy-keep-"));
  const targetRoot = path.join(root, "Dashboard-1234abcd");
  fs.mkdirSync(targetRoot);
  try {
    const env = activateWithCopy({ selectedRoot: root, targetRoot, files: [] }, {
      deleteError: "EPERM",
      answers: [(actions) => actions.find((action) => action === "removeAction"), undefined]
    });
    await env.commands.get("f4datadashb.removeDashboardDataCopy")(env.item);

    assert.equal(Object.keys(env.copies).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the copy indicator shows a checking state, then the result, in two view updates", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4data-copy-indicator-"));
  try {
    const targetRoot = path.join(root, "Dashboard-1234abcd");
    fs.mkdirSync(targetRoot);
    const env = activateWithCopy({ selectedRoot: root, targetRoot, files: [] }, { listDashboard: true });
    for (let attempt = 0; attempt < 50 && env.copyStateUpdates.length < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const dashboardPath = path.resolve("/dashboard");
    const labels = env.copyStateUpdates.map((update) => update.get(dashboardPath)?.label);
    assert.deepEqual(labels, ["localDataCopyChecking", "localDataCopyUpToDate"]);
    assert.equal(env.copyStateUpdates[1].get(dashboardPath).hasCopy, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
