const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { readDashboard, resolveDashboardEntry } = require("../out/dashboardService");

function withDashboard(manifest, files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4data-dashboard-entry-"));
  const dashboardPath = path.join(root, "dashboard");
  fs.mkdirSync(path.join(dashboardPath, "data"), { recursive: true });
  fs.mkdirSync(path.join(dashboardPath, "vue"), { recursive: true });
  fs.writeFileSync(path.join(dashboardPath, "package.json"), JSON.stringify(manifest));
  for (const file of files) {
    const filePath = path.join(dashboardPath, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "<html></html>");
  }
  try {
    run(dashboardPath, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("uses vue/index.html when htmlEntry is not declared", () => {
  withDashboard({ name: "d" }, ["vue/index.html"], (dashboardPath) => {
    const entry = resolveDashboardEntry(dashboardPath);
    assert.equal(entry.entryPath, path.join(dashboardPath, "vue", "index.html"));
    assert.equal(entry.issue, undefined);
  });
});

test("uses the declared htmlEntry, including in a subfolder", () => {
  withDashboard({ htmlEntry: "pages/main.html" }, ["vue/index.html", "vue/pages/main.html"], (dashboardPath) => {
    const entry = resolveDashboardEntry(dashboardPath);
    assert.equal(entry.entryPath, path.join(dashboardPath, "vue", "pages", "main.html"));
    assert.equal(entry.issue, undefined);
  });
});

test("does not require index.html when the declared htmlEntry exists", () => {
  withDashboard({ htmlEntry: "dashboard.html" }, ["vue/dashboard.html"], (dashboardPath) => {
    assert.equal(readDashboard(dashboardPath).path, dashboardPath);
  });
});

test("falls back to index.html and reports a missing htmlEntry", () => {
  withDashboard({ htmlEntry: "typo.html" }, ["vue/index.html"], (dashboardPath) => {
    const entry = resolveDashboardEntry(dashboardPath);
    assert.equal(entry.entryPath, path.join(dashboardPath, "vue", "index.html"));
    assert.equal(entry.issue, "missing");
  });
});

test("rejects htmlEntry paths outside vue/", () => {
  withDashboard({}, ["vue/index.html", "secret.html"], (dashboardPath) => {
    for (const htmlEntry of ["../secret.html", path.join(dashboardPath, "secret.html"), "."]) {
      const entry = resolveDashboardEntry(dashboardPath, { htmlEntry });
      assert.equal(entry.entryPath, path.join(dashboardPath, "vue", "index.html"), htmlEntry);
      assert.equal(entry.issue, "outside-vue", htmlEntry);
    }
  });
});

test("rejects a symlinked htmlEntry that points outside vue/", () => {
  withDashboard({ htmlEntry: "link.html" }, ["vue/index.html", "secret.html"], (dashboardPath) => {
    fs.symlinkSync(path.join(dashboardPath, "secret.html"), path.join(dashboardPath, "vue", "link.html"));
    const entry = resolveDashboardEntry(dashboardPath);
    assert.equal(entry.entryPath, path.join(dashboardPath, "vue", "index.html"));
    assert.equal(entry.issue, "missing");
  });
});

test("reports a non-string htmlEntry as invalid", () => {
  withDashboard({ htmlEntry: 42 }, ["vue/index.html"], (dashboardPath) => {
    const entry = resolveDashboardEntry(dashboardPath);
    assert.equal(entry.entryPath, path.join(dashboardPath, "vue", "index.html"));
    assert.equal(entry.issue, "invalid-value");
  });
});

test("treats a path through a file as a missing htmlEntry", () => {
  withDashboard({ htmlEntry: "index.html/nested.html" }, ["vue/index.html"], (dashboardPath) => {
    assert.equal(resolveDashboardEntry(dashboardPath).issue, "missing");
  });
});

test("a dashboard without any usable HTML entry is invalid", () => {
  withDashboard({ htmlEntry: "typo.html" }, [], (dashboardPath) => {
    assert.equal(resolveDashboardEntry(dashboardPath).entryPath, undefined);
    assert.throws(() => readDashboard(dashboardPath), /invalid-dashboard/);
  });
});
