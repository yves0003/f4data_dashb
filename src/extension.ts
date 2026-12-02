import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  DashboardInfo,
  findDashboards,
  normalizePath,
  readDashboard,
  resolveDashboardEntry
} from "./dashboardService";
import {
  DashboardFavoritesTreeProvider,
  DashboardDocumentsTreeProvider,
  DashboardCopyState,
  DashboardTreeItem,
  DashboardTreeProvider
} from "./dashboardTree";
import {
  DASHBOARD_WEBVIEW_TYPE,
  DashboardWebviewManager,
  describeEntryIssue,
  readDashboardRestoreState
} from "./dashboardWebview";
import { DataFile, DataFilesOverride, DuckDbService, resolveDashboardDataFiles } from "./duckdbService";
import { translate } from "./i18n";
import { extendMarkdownIt } from "./markdownPlugins";
import { ViewProgress } from "./viewProgress";
import {
  inspectUserDataCopy,
  isNetworkPath,
  isUserDataCopyMissing,
  isUsableUserCopyRecord,
  LocalCopyService,
  readLocalCopyOptions,
  sanitizeDirectoryName,
  UserDataCopy
} from "./localCopyService";

let activeDuckDbService: DuckDbService | undefined;
/** A local-copy indicator check longer than this shows the previous indicator (or "taking long"). */
const COPY_CHECK_TIMEOUT_MS = 30_000;
/** Views shown together (opening the container) trigger a single list reload within this window. */
const VIEW_VISIBILITY_REFRESH_WINDOW_MS = 500;

export function activate(context: vscode.ExtensionContext): { extendMarkdownIt: typeof extendMarkdownIt } {
  const language = vscode.env.language;
  const t = (key: Parameters<typeof translate>[1], ...values: string[]) => translate(language, key, ...values);
  // One loader on the dashboard view, kept active from the start of the list loading until the
  // last local-copy check finishes (including checks that continue after their time limit).
  const viewProgress = new ViewProgress((done) => {
    void vscode.window.withProgress({ location: { viewId: "f4datadashb.dashboards" } }, () => done);
  });
  context.subscriptions.push(viewProgress);
  const tree = new DashboardTreeProvider(
    context.globalState,
    language,
    (task) => viewProgress.run(task)
  );
  const duckDb = new DuckDbService();
  activeDuckDbService = duckDb;
  const localCopies = new LocalCopyService();
  const webviews = new DashboardWebviewManager(context, duckDb, language, localCopies);
  const diagnosticsOutput = vscode.window.createOutputChannel(t("diagnosticsTitle"));
  context.subscriptions.push(diagnosticsOutput);
  const readUserCopies = (): Record<string, UserDataCopy> =>
    context.globalState.get<Record<string, UserDataCopy>>("userDashboardDataCopies", {});
  let documentsTree: DashboardDocumentsTreeProvider | undefined;
  const copyKey = (dashboardPath: string): string => path.resolve(dashboardPath);
  const saveUserCopy = async (dashboardPath: string, copy: UserDataCopy | undefined): Promise<void> => {
    const copies = readUserCopies();
    const key = copyKey(dashboardPath);
    if (copy) {
      copies[key] = copy;
    } else {
      delete copies[key];
    }
    await context.globalState.update("userDashboardDataCopies", copies);
  };
  let copyStatusWatchers: vscode.FileSystemWatcher[] = [];
  let copyStatusSubscriptions: vscode.Disposable[] = [];
  let copyStatusTimer: NodeJS.Timeout | undefined;
  const runUserDataCopy = async (
    files: readonly DataFile[],
    selectedRoot: string,
    targetRoot: string
  ): Promise<UserDataCopy | undefined> => vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: t("preparingLocalCopy"),
    cancellable: true
  }, (progress, token) => localCopies.createUserCopy(
    files,
    selectedRoot,
    targetRoot,
    {
      report: (message, increment) => progress.report({ message, increment })
    },
    token
  ));
  const getDashboardCopyState = async (dashboard: DashboardInfo): Promise<DashboardCopyState> => {
    const withSessionState = (state: DashboardCopyState): DashboardCopyState => ({
      ...state,
      hasDatabaseSession: duckDb.hasDashboardSession(dashboard.path)
    });
    const configuredCopy = readUserCopies()[copyKey(dashboard.path)];
    let files: DataFile[];
    try {
      files = resolveDashboardDataFiles(dashboard.path);
    } catch {
      return withSessionState(configuredCopy
        ? {
          hasData: true,
          hasCopy: true,
          label: t("localDataCopyUnavailable"),
          tooltip: t("localDataCopyUnavailable")
        }
        : { hasData: false, hasCopy: false });
    }
    if (!configuredCopy) {
      if (files.length === 0) {
        return withSessionState({ hasData: false, hasCopy: false });
      }
      try {
        const sourceDirectories = [...new Set(files.map((file) => path.dirname(file.path)))];
        const networkSources = await Promise.all(sourceDirectories.map((directory) => isNetworkPath(directory)));
        return withSessionState({ hasData: networkSources.some(Boolean), hasCopy: false });
      } catch {
        return withSessionState({ hasData: true, hasCopy: false });
      }
    }
    let status: Awaited<ReturnType<typeof inspectUserDataCopy>>;
    try {
      status = await inspectUserDataCopy(configuredCopy, files);
    } catch {
      return withSessionState({
        hasData: true,
        hasCopy: true,
        label: t("localDataCopyUnavailable"),
        tooltip: configuredCopy.targetRoot
      });
    }
    const statusKey = status.missingCopy
      ? "localDataCopyMissing"
      : status.sourceChanged && status.copyChanged
        ? "localDataCopyBothChanged"
        : status.sourceChanged
          ? "localDataCopySourceChanged"
          : status.copyChanged
            ? "localDataCopyEdited"
            : "localDataCopyUpToDate";
    return withSessionState({
      hasData: true,
      hasCopy: true,
      label: t(statusKey),
      tooltip: `${t(statusKey)}\n${configuredCopy.targetRoot}`
    });
  };
  let copyIndicatorGeneration = 0;
  /**
   * Copy state with a time limit. A check still running when the limit is reached (large files to
   * hash, slow network) keeps going in the background and updates the indicator when it finishes,
   * unless a newer pass has started; meanwhile the previous indicator, or "check taking long", stays.
   */
  const checkCopyState = async (dashboard: DashboardInfo, generation: number): Promise<DashboardCopyState> => {
    const check = getDashboardCopyState(dashboard).catch((): DashboardCopyState => ({
      hasData: true,
      hasCopy: Boolean(readUserCopies()[copyKey(dashboard.path)]),
      label: t("localDataCopyUnavailable"),
      tooltip: t("localDataCopyUnavailable")
    }));
    let timer: NodeJS.Timeout | undefined;
    const timedOut = Symbol("timed out");
    const timeout = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), COPY_CHECK_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([check, timeout]);
      if (result !== timedOut) {
        return result;
      }
    } finally {
      clearTimeout(timer);
    }
    void viewProgress.track(check).then((state) => {
      if (generation === copyIndicatorGeneration) {
        tree.setCopyState(dashboard.path, state);
      }
    });
    const previous = tree.getCopyState(dashboard.path);
    if (previous && previous.label !== t("localDataCopyChecking")) {
      return previous;
    }
    const hasCopy = Boolean(readUserCopies()[copyKey(dashboard.path)]);
    return hasCopy
      ? { hasData: true, hasCopy, label: t("localDataCopyCheckSlow"), tooltip: t("localDataCopyCheckSlow") }
      : { hasData: true, hasCopy };
  };
  const refreshCopyIndicators = async (): Promise<void> => {
    const generation = ++copyIndicatorGeneration;
    const items = tree.getItems().filter((item): item is DashboardTreeItem => item instanceof DashboardTreeItem);
    const sourceDirectories = new Set<string>();

    // Dashboards with a copy but no indicator yet show "checking…" while their first check runs.
    const checking = new Map<string, DashboardCopyState>();
    for (const item of items) {
      if (readUserCopies()[copyKey(item.dashboard.path)] && !tree.getCopyState(item.dashboard.path)) {
        checking.set(item.dashboard.path, {
          hasData: true,
          hasCopy: true,
          label: t("localDataCopyChecking"),
          tooltip: t("localDataCopyChecking")
        });
      }
    }
    if (checking.size > 0) {
      tree.setCopyStates(checking);
    }

    // Checks run in parallel without blocking the extension host, then are applied in one batch
    // (one view refresh). The view's loader stays active while they run.
    const checks = Promise.all(items.map(async (item): Promise<[string, DashboardCopyState]> =>
      [item.dashboard.path, await checkCopyState(item.dashboard, generation)]
    ));
    const copyStates = await viewProgress.track(checks);
    if (generation !== copyIndicatorGeneration) {
      return;
    }
    tree.setCopyStates(new Map(copyStates));

    for (const item of items) {
      try {
        for (const file of resolveDashboardDataFiles(item.dashboard.path)) {
          sourceDirectories.add(path.dirname(file.path));
        }
      } catch {
        // The configured local copy may still be usable while its source is offline.
      }
      const copy: unknown = readUserCopies()[copyKey(item.dashboard.path)];
      for (const file of isUsableUserCopyRecord(copy) ? copy.files : []) {
        if (typeof file?.copyPath === "string") {
          sourceDirectories.add(path.dirname(file.copyPath));
        }
      }
    }
    for (const subscription of copyStatusSubscriptions) {
      subscription.dispose();
    }
    for (const watcher of copyStatusWatchers) {
      watcher.dispose();
    }
    copyStatusSubscriptions = [];
    copyStatusWatchers = [...sourceDirectories].map((directory) =>
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(directory), "*"))
    );
    const scheduleCopyStatusRefresh = (): void => {
      if (copyStatusTimer) {
        clearTimeout(copyStatusTimer);
      }
      copyStatusTimer = setTimeout(() => {
        copyStatusTimer = undefined;
        void refreshCopyIndicators().catch((error: unknown) => {
          void vscode.window.showErrorMessage(t("localCopyUpdateFailed", errorMessage(error)));
        });
      }, 500);
    };
    copyStatusSubscriptions = copyStatusWatchers.flatMap((watcher) => [
      watcher.onDidCreate(scheduleCopyStatusRefresh),
      watcher.onDidChange(scheduleCopyStatusRefresh),
      watcher.onDidDelete(scheduleCopyStatusRefresh)
    ]);
  };
  // Copy indicators can be slow (they inspect each dashboard's data files), so they are computed in
  // the background after the list is shown; overlapping requests are merged into one extra pass.
  let copyIndicatorsRun: Promise<void> | undefined;
  let copyIndicatorsQueued = false;
  const scheduleCopyIndicators = (): void => {
    if (copyIndicatorsRun) {
      copyIndicatorsQueued = true;
      return;
    }
    copyIndicatorsRun = viewProgress.track((async () => {
      do {
        copyIndicatorsQueued = false;
        await refreshCopyIndicators();
      } while (copyIndicatorsQueued);
    })().catch((error: unknown) => {
      void vscode.window.showErrorMessage(t("localCopyUpdateFailed", errorMessage(error)));
    }).finally(() => {
      copyIndicatorsRun = undefined;
    }));
  };
  const refreshDashboardTree = async (options: { force?: boolean } = {}) => {
    const result = await tree.refresh(options);
    scheduleCopyIndicators();
    return result;
  };
  context.subscriptions.push(duckDb.onDidChangeSessions(() => {
    void refreshCopyIndicators().catch((error: unknown) => {
      void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
    });
  }));
  context.subscriptions.push({
    dispose: () => {
      if (copyStatusTimer) {
        clearTimeout(copyStatusTimer);
      }
      for (const subscription of copyStatusSubscriptions) {
        subscription.dispose();
      }
      for (const watcher of copyStatusWatchers) {
        watcher.dispose();
      }
    }
  });
  /**
   * Opens a dashboard, into `restoredPanel` when VS Code is restoring a tab after a reload.
   * Returns false when it was not opened (cancelled, missing, invalid), so a restored tab can be closed.
   */
  const openDashboard = async (argument?: unknown, restoredPanel?: vscode.WebviewPanel): Promise<boolean> => {
      const dashboardPath = getDashboardPathArgument(argument);
      if (!dashboardPath) {
        return false;
      }
      documentsTree?.setSelectedDashboard(dashboardPath);
      let dashboardName = path.basename(dashboardPath);
      try {
        const current = readDashboard(dashboardPath);
        dashboardName = current.displayName;
        const configuredCopy = readUserCopies()[copyKey(current.path)];
        let dataOverride: DataFilesOverride | undefined;
        let skipAutomaticCopy = false;
        if (configuredCopy) {
          let sourceFiles: DataFile[] | undefined;
          try {
            sourceFiles = resolveDashboardDataFiles(current.path);
          } catch {
            sourceFiles = undefined;
          }
          // Only the presence of the copied files matters here: a quick check of the (usually
          // local) copy, without hashing and without touching the possibly remote sources.
          let missingCopy: boolean;
          try {
            missingCopy = !isUsableUserCopyRecord(configuredCopy) || await isUserDataCopyMissing(configuredCopy);
          } catch {
            // A damaged copy record is handled like a missing copy, so the dashboard can still open.
            missingCopy = true;
          }
          if (missingCopy) {
            const recreate = t("recreateLocalCopy");
            const useSource = t("useDashboardData");
            const action = await vscode.window.showWarningMessage(
              t("localCopyMissingQuestion", current.displayName),
              recreate,
              useSource
            );
            if (action === recreate) {
              if (!sourceFiles?.length) {
                void vscode.window.showErrorMessage(t("localCopyPathMissing"));
                return false;
              }
              try {
                if (!isUsableUserCopyRecord(configuredCopy)) {
                  throw new Error(t("localCopyRecordInvalid"));
                }
                const replacement = await runUserDataCopy(
                  sourceFiles,
                  configuredCopy.selectedRoot,
                  configuredCopy.targetRoot
                );
                if (!replacement) {
                  return false;
                }
                await saveUserCopy(current.path, replacement);
                dataOverride = dataFilesOverride(replacement);
              } catch (copyError) {
                void vscode.window.showErrorMessage(t("localCopyUpdateFailed", errorMessage(copyError)));
                return false;
              }
            } else if (action === useSource) {
              skipAutomaticCopy = true;
            } else {
              return false;
            }
          } else {
            dataOverride = dataFilesOverride(configuredCopy);
          }
        }
        await webviews.open(current.path, current.displayName, dataOverride, skipAutomaticCopy, restoredPanel);
        return true;
      } catch (error) {
        const reason = error instanceof Error && error.message.startsWith("invalid-package:")
          ? t("invalidPackage", error.message.slice("invalid-package:".length))
          : error instanceof Error && error.message === "invalid-dashboard"
            ? t("invalidDashboard")
            : errorMessage(error);
        void vscode.window.showErrorMessage(t("openFailed", dashboardName, reason));
        return false;
      }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand("f4datadashb.openDashboard", async (argument?: unknown) => {
      await openDashboard(argument);
    }),
    // Reopens dashboard tabs after VS Code restarts or the window reloads. The injected restore
    // script stores each tab's dashboard path in its webview state.
    vscode.window.registerWebviewPanelSerializer(DASHBOARD_WEBVIEW_TYPE, {
      deserializeWebviewPanel: async (panel: vscode.WebviewPanel, state: unknown) => {
        const dashboardPath = readDashboardRestoreState(state);
        let opened = false;
        try {
          opened = dashboardPath ? await openDashboard(dashboardPath, panel) : false;
        } finally {
          if (!opened) {
            panel.dispose();
          }
        }
      }
    }),
    vscode.commands.registerCommand("f4datadashb.openDashboardDocument", async (documentPath?: unknown) => {
      if (typeof documentPath !== "string" || !documentPath.trim()) {
        return;
      }
      try {
        const documentUri = vscode.Uri.file(documentPath);
        if (path.extname(documentPath).toLowerCase() === ".md") {
          await vscode.commands.executeCommand(
            "markdown.showPreview",
            documentUri,
            undefined,
            { locked: true }
          );
        } else if (!await vscode.env.openExternal(documentUri)) {
          throw new Error(t("openDocumentFailed", documentPath));
        }
      } catch (error) {
        void vscode.window.showErrorMessage(t("openDocumentFailed", errorMessage(error)));
      }
    })
  );
  context.subscriptions.push(vscode.commands.registerCommand(
    "f4datadashb.refreshDashboards",
    async () => {
      try {
        await refreshDashboardTree({ force: true });
      } catch (error) {
        void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
      }
    }
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "f4datadashb.diagnoseDashboard",
    async () => {
      try {
        await refreshDashboardTree();
      } catch (error) {
        void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
        return;
      }
      const dashboards = tree.getItems()
        .filter((item): item is DashboardTreeItem => item instanceof DashboardTreeItem);
      if (dashboards.length === 0) {
        void vscode.window.showInformationMessage(t("noDashboardsToDiagnose"));
        return;
      }
      const selected = await vscode.window.showQuickPick(
        dashboards.map((item) => ({
          label: item.dashboard.displayName,
          description: item.dashboard.path,
          dashboard: item.dashboard
        })),
        { placeHolder: t("chooseDiagnosticDashboard") }
      );
      if (!selected) {
        return;
      }
      try {
        const result = await duckDb.diagnoseSchema(selected.dashboard.path);
        diagnosticsOutput.clear();
        const entry = resolveDashboardEntry(selected.dashboard.path);
        diagnosticsOutput.appendLine(`${t("diagnosticsTitle")}: ${selected.dashboard.displayName}`);
        diagnosticsOutput.appendLine(t(
          "diagnosticsEntry",
          entry.entryPath ? path.relative(selected.dashboard.path, entry.entryPath) : "—"
        ));
        if (entry.issue) {
          diagnosticsOutput.appendLine(`  ${describeEntryIssue(language, entry)}`);
        }
        diagnosticsOutput.appendLine(t("diagnosticsFiles", result.files.join(", ") || "—"));
        diagnosticsOutput.appendLine("");
        diagnosticsOutput.appendLine(t("diagnosticsAvailableSchema"));
        if (result.datasets.length === 0) {
          diagnosticsOutput.appendLine(`  ${t("diagnosticsNoDatasets")}`);
        }
        for (const dataset of result.datasets) {
          const schema = dataset.error
            ? `${dataset.name}: ${dataset.error}`
            : `${dataset.name}: ${dataset.columns.join(", ") || "—"}`;
          diagnosticsOutput.appendLine(`  ${schema}`);
        }
        diagnosticsOutput.appendLine("");

        const issueCount = (entry.issue ? 1 : 0)
          + result.datasets.filter((dataset) => dataset.error).length
          + result.checks.filter((check) =>
            check.status === "missing-dataset" || check.status === "missing-columns"
          ).length;
        if (!result.configured) {
          diagnosticsOutput.appendLine(t("diagnosticsNoExpectedSchema"));
        } else {
          diagnosticsOutput.appendLine(t("diagnosticsExpectedSchema"));
          for (const check of result.checks) {
            if (check.status === "valid") {
              diagnosticsOutput.appendLine(`  ${t("diagnosticsValid", check.dataset)}`);
            } else if (check.status === "missing-dataset") {
              diagnosticsOutput.appendLine(
                `  ${t("diagnosticsMissingDataset", check.dataset)} ${t("diagnosticsMissingDatasetAdvice")}`
              );
            } else if (check.status === "missing-columns") {
              diagnosticsOutput.appendLine(
                `  ${t("diagnosticsMissingColumns", check.dataset, check.missingColumns.join(", "))}`
              );
              diagnosticsOutput.appendLine(`    ${t("diagnosticsMissingColumnsAdvice")}`);
            } else if (check.status === "unavailable") {
              diagnosticsOutput.appendLine(
                `  ${t("diagnosticsUnavailable", check.dataset, diagnosticError(t, check.error))}`
              );
            } else {
              diagnosticsOutput.appendLine(
                `  ${t("diagnosticsSkipped", check.dataset, diagnosticError(t, check.error))}`
              );
            }
          }
        }
        diagnosticsOutput.show(true);
        if (issueCount > 0) {
          void vscode.window.showWarningMessage(t("diagnosticsIssues", String(issueCount)));
        } else if (!result.configured) {
          void vscode.window.showInformationMessage(t("diagnosticsNoExpectedSchema"));
        } else {
          void vscode.window.showInformationMessage(t("diagnosticsPassed"));
        }
      } catch (error) {
        diagnosticsOutput.clear();
        diagnosticsOutput.appendLine(`${t("diagnosticsTitle")}: ${selected.dashboard.displayName}`);
        diagnosticsOutput.appendLine(errorMessage(error));
        diagnosticsOutput.show(true);
        void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
      }
    }
  ));
  /** Shows a message with a button that opens `folder` in Finder / Explorer, when it still exists. */
  const showWithRevealFolder = async (
    severity: "info" | "warning",
    message: string,
    folder: string | undefined
  ): Promise<void> => {
    const reveal = t("revealCopyFolder");
    const actions = folder && fs.existsSync(folder) ? [reveal] : [];
    const action = severity === "warning"
      ? await vscode.window.showWarningMessage(message, ...actions)
      : await vscode.window.showInformationMessage(message, ...actions);
    if (action === reveal && folder) {
      await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(folder));
    }
  };
  const storedCopyFolder = (copy: unknown): string | undefined =>
    typeof copy === "object" && copy !== null && "targetRoot" in copy && typeof copy.targetRoot === "string"
      ? path.resolve(copy.targetRoot)
      : undefined;
  /**
   * Stops using the local copy without touching its files. It only clears the stored setting, so it
   * works whatever state the copy folder is in (locked, damaged, offline, renamed dashboard).
   */
  const unlinkUserCopy = async (dashboard: DashboardInfo, previous: unknown): Promise<void> => {
    await saveUserCopy(dashboard.path, undefined);
    await webviews.updateDataCopy(dashboard.path, undefined, true);
    await refreshDashboardTree();
    const folder = storedCopyFolder(previous);
    void showWithRevealFolder("info", t("localCopyUnlinked", dashboard.displayName, folder ?? "—"), folder);
  };
  /** Asks for a folder and creates a new copy there; returns undefined when cancelled. */
  const createCopyInChosenFolder = async (
    dashboard: DashboardInfo,
    configuredCopy: unknown
  ): Promise<UserDataCopy | undefined> => {
    const files = resolveDashboardDataFiles(dashboard.path);
    if (files.length === 0) {
      void vscode.window.showErrorMessage(t("localCopyNoSourceFiles"));
      return undefined;
    }
    const locations = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: t("chooseLocalCopyFolder"),
      title: t("chooseLocalCopyFolder")
    });
    if (!locations?.length) {
      return undefined;
    }
    let networkDestination = false;
    try {
      networkDestination = await isNetworkPath(locations[0].fsPath);
    } catch {
      networkDestination = true;
    }
    if (networkDestination) {
      const continueAction = t("continueCopy");
      const action = await vscode.window.showWarningMessage(
        t("localDataCopyNetworkWarning"),
        continueAction,
        t("cancel")
      );
      if (action !== continueAction) {
        return undefined;
      }
    }

    const targetRoot = dashboardCopyTarget(dashboard, locations[0].fsPath);
    if (fs.existsSync(targetRoot) && storedCopyFolder(configuredCopy) !== path.resolve(targetRoot)) {
      const replaceAction = t("replaceFile");
      const action = await vscode.window.showWarningMessage(
        t("localCopyExistingTarget"),
        { modal: true },
        replaceAction,
        t("cancel")
      );
      if (action !== replaceAction) {
        return undefined;
      }
    }

    const copy = await runUserDataCopy(files, locations[0].fsPath, targetRoot);
    if (!copy) {
      void vscode.window.showInformationMessage(t("copyCancelled"));
      return undefined;
    }
    await saveUserCopy(dashboard.path, copy);
    await webviews.updateDataCopy(dashboard.path, dataFilesOverride(copy));
    await refreshDashboardTree();
    return copy;
  };
  /** Copies the data again into the copy's current folder. */
  const recreateUserCopy = async (
    dashboard: DashboardInfo,
    configuredCopy: UserDataCopy,
    confirmIfEdited: boolean
  ): Promise<UserDataCopy | undefined> => {
    const files = resolveDashboardDataFiles(dashboard.path);
    if (files.length === 0) {
      void vscode.window.showErrorMessage(t("localCopyNoSourceFiles"));
      return undefined;
    }
    if (confirmIfEdited) {
      let copyChanged = false;
      try {
        const status = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: t("checkingLocalCopy") },
          () => inspectUserDataCopy(configuredCopy, files)
        );
        copyChanged = status.copyChanged;
      } catch {
        // A copy that cannot even be inspected is replaced without asking about local edits.
      }
      if (copyChanged) {
        const continueAction = t("continueCopy");
        const action = await vscode.window.showWarningMessage(
          t("localCopyOverwriteEdited"),
          { modal: true },
          continueAction,
          t("cancel")
        );
        if (action !== continueAction) {
          return undefined;
        }
      }
    }
    const copy = await runUserDataCopy(files, configuredCopy.selectedRoot, configuredCopy.targetRoot);
    if (!copy) {
      void vscode.window.showInformationMessage(t("copyCancelled"));
      return undefined;
    }
    await saveUserCopy(dashboard.path, copy);
    await webviews.updateDataCopy(dashboard.path, dataFilesOverride(copy));
    await refreshDashboardTree();
    return copy;
  };
  /** Deletes the copy folder, then clears the setting; on failure, offers to unlink instead. */
  const deleteUserCopy = async (dashboard: DashboardInfo, configuredCopy: unknown): Promise<void> => {
    const removeAction = t("removeAction");
    const action = await vscode.window.showWarningMessage(
      t("removeCopyConfirmation", dashboard.displayName),
      { modal: true },
      removeAction,
      t("cancel")
    );
    if (action !== removeAction) {
      return;
    }
    try {
      if (!isUsableUserCopyRecord(configuredCopy)) {
        throw new Error(t("localCopyRecordInvalid"));
      }
      await webviews.updateDataCopy(dashboard.path, undefined, true);
      if (fs.existsSync(configuredCopy.targetRoot)) {
        localCopies.deleteUserCopy(configuredCopy.targetRoot, configuredCopy.selectedRoot);
      }
      await saveUserCopy(dashboard.path, undefined);
      await refreshDashboardTree();
      void vscode.window.showInformationMessage(t("localCopyDeleted", dashboard.displayName));
    } catch (error) {
      const folder = storedCopyFolder(configuredCopy);
      const unlinkAction = t("unlinkAnyway");
      const choice = await vscode.window.showWarningMessage(
        t("localCopyDeleteFailedQuestion", dashboard.displayName, errorMessage(error), folder ?? "—"),
        { modal: true },
        unlinkAction
      );
      if (choice === unlinkAction) {
        await unlinkUserCopy(dashboard, configuredCopy);
      }
    }
  };
  /** Creates a copy in a new folder, then offers to delete the previous one. */
  const changeUserCopyLocation = async (dashboard: DashboardInfo, previous: unknown): Promise<void> => {
    const copy = await createCopyInChosenFolder(dashboard, previous);
    if (!copy) {
      return;
    }
    void vscode.window.showInformationMessage(t("localCopyMoved", dashboard.displayName, copy.targetRoot));
    const previousFolder = storedCopyFolder(previous);
    if (!previousFolder || previousFolder === path.resolve(copy.targetRoot) || !fs.existsSync(previousFolder)) {
      return;
    }
    if (!isUsableUserCopyRecord(previous)) {
      // Without a trustworthy record, never delete automatically: let the user check the folder.
      void showWithRevealFolder(
        "warning",
        t("oldCopyDeleteFailed", t("localCopyRecordInvalid"), previousFolder),
        previousFolder
      );
      return;
    }
    const deleteAction = t("deleteAction");
    const choice = await vscode.window.showWarningMessage(
      t("deleteOldCopyQuestion", previousFolder),
      { modal: true },
      deleteAction,
      t("keepAction")
    );
    if (choice !== deleteAction) {
      return;
    }
    try {
      localCopies.deleteUserCopy(previous.targetRoot, previous.selectedRoot);
    } catch (error) {
      void showWithRevealFolder("warning", t("oldCopyDeleteFailed", errorMessage(error), previousFolder), previousFolder);
    }
  };

  context.subscriptions.push(vscode.commands.registerCommand(
    "f4datadashb.copyDashboardData",
    async (item?: DashboardTreeItem) => {
      const dashboard = item?.dashboard;
      if (!dashboard) {
        return;
      }
      try {
        const configuredCopy = readUserCopies()[copyKey(dashboard.path)];
        const copy = await createCopyInChosenFolder(dashboard, configuredCopy);
        if (copy) {
          void vscode.window.showInformationMessage(t(
            configuredCopy ? "localCopyUpdated" : "localCopyCreated",
            dashboard.displayName
          ));
        }
      } catch (error) {
        void vscode.window.showErrorMessage(t("localCopyUpdateFailed", errorMessage(error)));
      }
    }
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "f4datadashb.updateDashboardDataCopy",
    async (item?: DashboardTreeItem) => {
      const dashboard = item?.dashboard;
      const configuredCopy: unknown = dashboard ? readUserCopies()[copyKey(dashboard.path)] : undefined;
      if (!dashboard || !configuredCopy) {
        return;
      }
      try {
        if (!isUsableUserCopyRecord(configuredCopy)) {
          throw new Error(t("localCopyRecordInvalid"));
        }
        if (await recreateUserCopy(dashboard, configuredCopy, true)) {
          void vscode.window.showInformationMessage(t("localCopyUpdated", dashboard.displayName));
        }
      } catch (error) {
        void vscode.window.showErrorMessage(t("localCopyUpdateFailed", errorMessage(error)));
      }
    }
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "f4datadashb.removeDashboardDataCopy",
    async (item?: DashboardTreeItem) => {
      const dashboard = item?.dashboard;
      const configuredCopy: unknown = dashboard ? readUserCopies()[copyKey(dashboard.path)] : undefined;
      if (!dashboard || !configuredCopy) {
        return;
      }
      await deleteUserCopy(dashboard, configuredCopy);
    }
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "f4datadashb.manageDashboardDataCopy",
    async (item?: DashboardTreeItem) => {
      const dashboard = item?.dashboard;
      const configuredCopy: unknown = dashboard ? readUserCopies()[copyKey(dashboard.path)] : undefined;
      if (!dashboard || !configuredCopy) {
        return;
      }
      type ManageAction = "change" | "recreate" | "unlink" | "remove";
      const usable = isUsableUserCopyRecord(configuredCopy);
      const choices: Array<vscode.QuickPickItem & { action: ManageAction }> = [
        {
          action: "change",
          label: `$(folder-opened) ${t("manageCopyChangeLocation")}`,
          detail: t("manageCopyChangeLocationDetail")
        },
        ...(usable ? [{
          action: "recreate" as const,
          label: `$(refresh) ${t("manageCopyRecreate")}`,
          detail: t("manageCopyRecreateDetail")
        }] : []),
        {
          action: "unlink",
          label: `$(debug-disconnect) ${t("manageCopyUnlink")}`,
          detail: t("manageCopyUnlinkDetail")
        },
        {
          action: "remove",
          label: `$(trash) ${t("manageCopyRemove")}`,
          detail: t("manageCopyRemoveDetail")
        }
      ];
      const selected = await vscode.window.showQuickPick(choices, {
        placeHolder: t(
          "manageCopyPlaceholder",
          dashboard.displayName,
          storedCopyFolder(configuredCopy) ?? t("localCopyRecordInvalid")
        )
      });
      if (!selected) {
        return;
      }
      try {
        if (selected.action === "change") {
          await changeUserCopyLocation(dashboard, configuredCopy);
        } else if (selected.action === "recreate" && isUsableUserCopyRecord(configuredCopy)) {
          if (await recreateUserCopy(dashboard, configuredCopy, false)) {
            void vscode.window.showInformationMessage(t("localCopyUpdated", dashboard.displayName));
          }
        } else if (selected.action === "unlink") {
          await unlinkUserCopy(dashboard, configuredCopy);
        } else if (selected.action === "remove") {
          await deleteUserCopy(dashboard, configuredCopy);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(t("localCopyUpdateFailed", errorMessage(error)));
      }
    }
  ));
  const treeView = vscode.window.createTreeView("f4datadashb.dashboards", { treeDataProvider: tree });
  const favoritesTree = new DashboardFavoritesTreeProvider(tree, language);
  const favoritesView = vscode.window.createTreeView("f4datadashb.favorites", {
    treeDataProvider: favoritesTree
  });
  documentsTree = new DashboardDocumentsTreeProvider(language, tree.onDidChangeTreeData);
  const documentsView = vscode.window.createTreeView("f4datadashb.documents", {
    treeDataProvider: documentsTree
  });
  // VS Code has no visibility event for the view container, only for each view. All three views
  // depend on the dashboard list, so any of them becoming visible reloads it. Opening the container
  // shows several views at once: only the first event in a short window starts a load.
  let lastVisibilityRefreshAt = Number.NEGATIVE_INFINITY;
  const refreshWhenShown = ({ visible }: vscode.TreeViewVisibilityChangeEvent): void => {
    const now = Date.now();
    if (!visible || now - lastVisibilityRefreshAt < VIEW_VISIBILITY_REFRESH_WINDOW_MS) {
      return;
    }
    lastVisibilityRefreshAt = now;
    void refreshDashboardTree({ force: true }).catch((error: unknown) => {
      void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
    });
  };
  context.subscriptions.push(
    treeView.onDidChangeVisibility(refreshWhenShown),
    favoritesView.onDidChangeVisibility(refreshWhenShown),
    documentsView.onDidChangeVisibility(refreshWhenShown)
  );
  const initialDashboardSelection = treeView.selection?.[0];
  if (initialDashboardSelection instanceof DashboardTreeItem) {
    documentsTree.setSelectedDashboard(initialDashboardSelection.dashboard.path);
  }
  context.subscriptions.push(
    treeView.onDidChangeSelection(({ selection }) => {
      const selected = selection[0];
      if (selected instanceof DashboardTreeItem) {
        documentsTree.setSelectedDashboard(selected.dashboard.path);
      }
    })
  );
  context.subscriptions.push(
    treeView,
    tree,
    favoritesView,
    favoritesTree,
    documentsView,
    documentsTree
  );

  try {
    const localCopyOptions = readLocalCopyOptions(vscode.workspace.getConfiguration("f4datadashb"));
    if (localCopyOptions.mode !== "off") {
      localCopies.purge(localCopyOptions.keep);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(t("localCopyFailed", errorMessage(error)));
  }

  void refreshDashboardTree().then((result) => {
    if (result.invalidCount > 0) {
      void vscode.window.showWarningMessage(t("invalidStoredDashboards", String(result.invalidCount)));
    }
    if (result.unavailableCount > 0) {
      void vscode.window.showWarningMessage(
        t("unavailableStoredDashboards", String(result.unavailableCount))
      );
    }
  }).catch((error: unknown) => {
    void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("f4datadashb.importDashboard", async () => {
      try {
        const selections = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: true,
          openLabel: t("chooseDashboardFolders"),
          title: t("chooseDashboardFolders")
        });
        if (!selections?.length) {
          return;
        }
        const candidates = findDashboards(selections.map((selection) => selection.fsPath));
        if (!candidates.length) {
          void vscode.window.showInformationMessage(t("noDashboardsFound"));
          return;
        }
        const added = await tree.add(candidates);
        await refreshCopyIndicators();
        if (added === 0) {
          if (candidates.length === 1) {
            void vscode.window.showWarningMessage(t("dashboardAlreadyImported"));
          }
          return;
        }
        void vscode.window.showInformationMessage(t("dashboardImported", String(added)));
      } catch (error) {
        void vscode.window.showErrorMessage(t("importFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.createDashboard", async () => {
      try {
        const framework = await promptDashboardFramework();
        if (!framework) {
          return;
        }
        const displayName = await promptDashboardTitle(t);
        if (!displayName) {
          return;
        }
        const locations = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: t("chooseCreateLocation"),
          title: t("folderPickerTitle")
        });
        if (!locations?.length) {
          return;
        }
        await initializeDashboard(locations[0].fsPath, displayName, language, framework, tree, t);
        await refreshCopyIndicators();
      } catch (error) {
        void vscode.window.showErrorMessage(t("createFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.generateDashboardInFolder", async (resource?: vscode.Uri) => {
      try {
        if (!resource || resource.scheme !== "file" || !fs.statSync(resource.fsPath).isDirectory()) {
          void vscode.window.showErrorMessage(t("selectFolderError"));
          return;
        }
        const framework = await promptDashboardFramework();
        if (!framework) {
          return;
        }
        const displayName = await promptDashboardTitle(t);
        if (!displayName) {
          return;
        }
        await initializeDashboard(resource.fsPath, displayName, language, framework, tree, t);
        await refreshCopyIndicators();
      } catch (error) {
        void vscode.window.showErrorMessage(t("createFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.removeDashboard", async (item?: DashboardTreeItem) => {
      const dashboard = item?.dashboard;
      if (!dashboard) {
        return;
      }
      const answer = await vscode.window.showWarningMessage(
        t("removeConfirmation", dashboard.displayName),
        { modal: true },
        t("removeAction"),
        t("cancel")
      );
      if (answer !== t("removeAction")) {
        return;
      }
      try {
        await tree.remove(dashboard.path);
        await refreshCopyIndicators();
        void vscode.window.showInformationMessage(t("dashboardRemoved", dashboard.displayName));
      } catch (error) {
        void vscode.window.showErrorMessage(t("removeFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.addFavorite", async (item?: DashboardTreeItem) => {
      if (!item?.dashboard) {
        return;
      }
      try {
        if (!tree.isFavorite(item.dashboard.path)) {
          await tree.toggleFavorite(item.dashboard.path);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(t("favoriteUpdateFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.removeFavorite", async (item?: DashboardTreeItem) => {
      if (!item?.dashboard) {
        return;
      }
      try {
        await tree.removeFavorite(item.dashboard.path);
      } catch (error) {
        void vscode.window.showErrorMessage(t("favoriteUpdateFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.clearLocalCopies", async () => {
      try {
        const removed = localCopies.clearUnusedCopies();
        void vscode.window.showInformationMessage(t("localCopiesCleared", String(removed)));
      } catch (error) {
        void vscode.window.showErrorMessage(t("localCopyFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.releaseDashboardDatabase", async (item?: DashboardTreeItem) => {
      if (!item?.dashboard) {
        return;
      }
      try {
        await duckDb.releaseDashboard(item.dashboard.path);
        void vscode.window.showInformationMessage(t("dashboardDatabaseReleased", item.dashboard.displayName));
      } catch (error) {
        void vscode.window.showErrorMessage(t("releaseDatabaseFailed", errorMessage(error)));
      }
    }),
    vscode.commands.registerCommand("f4datadashb.openSettings", async () => {
      await vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "@ext:yves0003.f4datadashb"
      );
    })
  );
  return { extendMarkdownIt };
}

export async function deactivate(): Promise<void> {
  const service = activeDuckDbService;
  activeDuckDbService = undefined;
  await service?.dispose();
}

type Translator = (key: Parameters<typeof translate>[1], ...values: string[]) => string;
type DashboardFramework = "react" | "vanilla";

async function promptDashboardFramework(): Promise<DashboardFramework | undefined> {
  const choice = await vscode.window.showQuickPick([
    {
      label: "$(symbol-class) React",
      description: translate(vscode.env.language, "reactFrameworkDescription"),
      framework: "react" as const
    },
    {
      label: `$(code) ${translate(vscode.env.language, "vanillaFrameworkLabel")}`,
      description: translate(vscode.env.language, "vanillaFrameworkDescription"),
      framework: "vanilla" as const
    }
  ], {
    placeHolder: translate(vscode.env.language, "chooseFramework"),
    ignoreFocusOut: true
  });
  return choice?.framework;
}

async function promptDashboardTitle(t: Translator): Promise<string | undefined> {
  const title = await vscode.window.showInputBox({
    prompt: t("dashboardTitle"),
    validateInput: (value) => toTechnicalName(value)
      ? undefined
      : t("invalidName")
  });
  return title?.trim() || undefined;
}

async function initializeDashboard(
  selectedPath: string,
  displayName: string,
  language: string,
  framework: DashboardFramework,
  tree: DashboardTreeProvider,
  t: Translator
): Promise<void> {
  const dashboardPath = normalizePath(selectedPath);
  const technicalName = toTechnicalName(displayName);
  const manifestPath = path.join(dashboardPath, "package.json");
  const manifest = mergeDashboardManifest(
    fs.existsSync(manifestPath) ? readPackageManifest(manifestPath) : {},
    technicalName,
    displayName,
    framework
  );
  const generatedFiles = getDashboardFiles(displayName, language, framework);
  const filesToWrite = new Map(generatedFiles);
  for (const relativePath of generatedFiles.keys()) {
    const existingPath = path.join(dashboardPath, relativePath);
    if (!fs.existsSync(existingPath)) {
      continue;
    }
    if (!fs.statSync(existingPath).isFile()) {
      throw new Error(`${relativePath} exists and is not a file`);
    }
    const answer = await vscode.window.showWarningMessage(
      t("generatedFileExists", relativePath),
      { modal: true },
      t("replaceFile"),
      t("keepFile"),
      t("cancel")
    );
    if (answer === t("cancel") || answer === undefined) {
      return;
    }
    if (answer === t("keepFile")) {
      filesToWrite.delete(relativePath);
    }
  }

  const directories = framework === "react"
    ? ["data", "vue", "src"]
    : ["data", "vue"];
  for (const directory of directories) {
    fs.mkdirSync(path.join(dashboardPath, directory), { recursive: true });
  }
  for (const [relativePath, contents] of filesToWrite) {
    const filePath = path.join(dashboardPath, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${contents.trim()}\n`, "utf8");
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const dashboard = readDashboard(dashboardPath);
  await tree.add([dashboard]);
  void vscode.window.showInformationMessage(t("dashboardCreated", displayName));
}

function toTechnicalName(title: string): string {
  return title.trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getDashboardFiles(
  title: string,
  language: string,
  framework: DashboardFramework
): Map<string, string> {
  if (framework === "vanilla") {
    return new Map([
      [path.join("vue", "index.html"), htmlTemplate(title, language, framework)],
      [path.join("vue", "app.js"), vanillaAppTemplate(title)],
      [path.join("vue", "style.css"), appStyles],
      ["SKILL_GUIDE.md", skillGuide(title, framework)]
    ]);
  }

  return new Map([
    ["vite.config.js", viteReactConfig],
    [path.join("vue", "index.html"), dashboardPlaceholder(title, language)],
    [path.join("src", "index.html"), htmlTemplate(title, language, framework)],
    [path.join("src", "App.jsx"), reactAppTemplate(title)],
    [path.join("src", "style.css"), appStyles],
    ["SKILL_GUIDE.md", skillGuide(title, framework)]
  ]);
}

function readPackageManifest(manifestPath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("package.json must contain a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function mergeDashboardManifest(
  existing: Record<string, unknown>,
  technicalName: string,
  title: string,
  framework: DashboardFramework
): Record<string, unknown> {
  const defaultScripts = framework === "react" ? {
    dev: "vite --host 127.0.0.1",
    build: "vite build",
    watch: "vite build --watch"
  } : {};
  const defaultDependencies: Record<string, string> = framework === "react"
    ? { react: "^18.3.1", "react-dom": "^18.3.1" }
    : {};
  const defaultDevDependencies: Record<string, string> = framework === "react"
    ? { "@vitejs/plugin-react": "^4.3.1", vite: "^5.4.0" }
    : {};
  const existingScripts = asStringRecord(existing.scripts);
  const existingDependencies = asStringRecord(existing.dependencies);
  const existingDevDependencies = asStringRecord(existing.devDependencies);

  return {
    ...existing,
    name: technicalName,
    displayName: title,
    title,
    version: typeof existing.version === "string" ? existing.version : "1.0.0",
    private: typeof existing.private === "boolean" ? existing.private : true,
    description: typeof existing.description === "string" ? existing.description : `${title} data dashboard`,
    scripts: { ...defaultScripts, ...existingScripts },
    dependencies: { ...defaultDependencies, ...existingDependencies },
    devDependencies: { ...defaultDevDependencies, ...existingDevDependencies }
  };
}

function asStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}

function dashboardPlaceholder(title: string, language: string): string {
  const instruction = translate(language, "buildRequired");
  const lang = language.toLowerCase().startsWith("fr") ? "fr" : "en";
  return `<!doctype html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(title)}</title>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(instruction)}</p>
    </main>
  </body>
</html>`;
}

const viteReactConfig = `
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const projectDirectory = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(projectDirectory, "src"),
  base: "./",
  plugins: [react()],
  build: {
    outDir: path.resolve(projectDirectory, "vue"),
    emptyOutDir: true
  }
});
`;

const appStyles = `
:root {
  color-scheme: light dark;
  font-family: var(--vscode-font-family, sans-serif);
  color: var(--vscode-foreground, #222);
  background: var(--vscode-editor-background, #fff);
}
body { margin: 0; padding: 1.25rem; }
main { max-width: 1100px; margin: 0 auto; }
header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
button {
  padding: 0.4rem 0.8rem;
  color: var(--vscode-button-foreground, #fff);
  background: var(--vscode-button-background, #1769aa);
  border: 0;
  border-radius: 3px;
  cursor: pointer;
}
textarea {
  display: block;
  width: 100%;
  min-height: 6rem;
  margin: 0.5rem 0;
  color: inherit;
  background: var(--vscode-input-background, transparent);
  border: 1px solid var(--vscode-input-border, #888);
}
section { overflow: auto; margin-top: 1.5rem; }
pre { padding: 1rem; overflow: auto; background: var(--vscode-textCodeBlock-background, #8882); }
`;

function htmlTemplate(title: string, language: string, framework: DashboardFramework): string {
  const lang = language.toLowerCase().startsWith("fr") ? "fr" : "en";
  const isReact = framework === "react";
  return `<!doctype html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="./style.css" />
  </head>
  <body>
    ${isReact ? '<div id="root"></div>' : '<main id="app"></main>'}
    <script ${isReact ? 'type="module"' : "defer"} src="./${isReact ? "App.jsx" : "app.js"}"></script>
  </body>
</html>`;
}

function reactAppTemplate(title: string): string {
  const titleValue = JSON.stringify(title);
  return `import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : undefined;
const dashboardTitle = ${titleValue};
let requestSequence = 0;
let activeRequestId;
const nextRequestId = () => \`\${Date.now()}-\${++requestSequence}\`;
const browserData = {
  files: ["Browser preview"],
  datasets: [{
    name: "Sample data",
    columns: ["category", "value"],
    rows: [{ category: "Example", value: 42 }]
  }]
};

function App() {
  const [state, setState] = useState({ status: "loading", data: null, error: "" });
  const [sql, setSql] = useState("SHOW TABLES");
  const [result, setResult] = useState(null);
  const french = navigator.language.toLowerCase().startsWith("fr");

  useEffect(() => {
    const onMessage = (event) => {
      const message = event.data;
      if (message.command === "initData") {
        const datasets = message.data?.datasets ?? [];
        setState({
          status: datasets.length > 0 ? "ready" : "empty",
          data: message.data,
          error: ""
        });
      } else if (message.command === "dashboardError") {
        setState({ status: "error", data: null, error: message.error });
      } else if (message.command === "queryResult") {
        if (message.requestId === activeRequestId) {
          activeRequestId = undefined;
          setResult(message);
        }
      } else if (message.command === "queryError" && message.requestId === activeRequestId) {
        activeRequestId = undefined;
        setState((current) => ({ ...current, error: message.error }));
      }
    };
    window.addEventListener("message", onMessage);
    if (vscode) {
      vscode.postMessage({ command: "ready" });
    } else {
      setState({ status: "ready", data: browserData, error: "" });
    }
    return () => {
      window.removeEventListener("message", onMessage);
      if (vscode && activeRequestId) {
        vscode.postMessage({ command: "cancelQuery", requestId: activeRequestId });
      }
    };
  }, []);

  const refresh = () => {
    if (vscode) {
      if (activeRequestId) {
        vscode.postMessage({ command: "cancelQuery", requestId: activeRequestId });
        activeRequestId = undefined;
      }
      vscode.postMessage({ command: "refresh" });
    } else {
      setResult(null);
      setState({ status: "ready", data: browserData, error: "" });
    }
  };

  const query = () => {
    if (vscode) {
      if (activeRequestId) {
        vscode.postMessage({ command: "cancelQuery", requestId: activeRequestId });
      }
      activeRequestId = nextRequestId();
      vscode.postMessage({
        command: "runQuery",
        requestId: activeRequestId,
        sql,
        force: true
      });
    } else {
      setResult({
        name: "Browser preview (sample data)",
        columns: browserData.datasets[0].columns,
        rows: browserData.datasets[0].rows
      });
    }
  };

  if (state.status === "loading") return <main><p role="status">{french ? "Chargement des données…" : "Loading data…"}</p></main>;
  if (state.status === "error") return <main><h1>{dashboardTitle}</h1><p role="alert">{state.error}</p><button onClick={refresh}>{french ? "Réessayer" : "Retry"}</button></main>;
  if (state.status === "empty") return <main><h1>{dashboardTitle}</h1><p>{french ? "Aucun fichier CSV, TSV, Parquet ou DuckDB dans data/." : "No CSV, TSV, Parquet, or DuckDB file in data/."}</p></main>;

  return <main>
    <header><h1>{dashboardTitle}</h1><button onClick={refresh}>{french ? "Actualiser" : "Refresh"}</button></header>
    <p>{state.data.files.join(", ")}</p>
    <label htmlFor="sql">{french ? "Requête DuckDB" : "DuckDB query"}</label>
    <textarea id="sql" value={sql} onChange={(event) => setSql(event.target.value)} />
    <button onClick={query}>{french ? "Exécuter" : "Run"}</button>
    {state.error && <p role="alert">{state.error}</p>}
    {result?.truncated && <p role="status">{french ? \`Résultats limités aux \${result.maxRows} premières lignes.\` : \`Results limited to the first \${result.maxRows} rows.\`}</p>}
    {(result ? [result] : state.data.datasets).map((dataset, index) => <section key={dataset.name ?? index}>
      <h2>{dataset.name ?? (french ? "Résultat de la requête" : "Query result")}</h2>
      {dataset.error ? <p role="alert">{dataset.error}</p> : <pre>{JSON.stringify(dataset.rows, null, 2)}</pre>}
    </section>)}
  </main>;
}

createRoot(document.getElementById("root")).render(<App />);
`;
}

function vanillaAppTemplate(title: string): string {
  const titleValue = JSON.stringify(title);
  return `const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : undefined;
const dashboardTitle = ${titleValue};
const browserData = {
  files: ["Browser preview"],
  datasets: [{
    name: "Sample data",
    columns: ["category", "value"],
    rows: [{ category: "Example", value: 42 }]
  }]
};
const french = navigator.language.toLowerCase().startsWith("fr");
const app = document.getElementById("app");
let state = { status: "loading", data: null, error: "" };
let result = null;
let sql = "SHOW TABLES";
let requestSequence = 0;
let activeRequestId;
const nextRequestId = () => \`\${Date.now()}-\${++requestSequence}\`;

function render() {
  app.replaceChildren();
  const main = document.createElement("main");
  app.append(main);

  if (state.status === "loading") {
    const loading = document.createElement("p");
    loading.setAttribute("role", "status");
    loading.textContent = french ? "Chargement des données…" : "Loading data…";
    main.append(loading);
    return;
  }

  const heading = document.createElement("h1");
  heading.textContent = dashboardTitle;
  main.append(heading);

  if (state.status === "error") {
    const error = document.createElement("p");
    error.setAttribute("role", "alert");
    error.textContent = state.error;
    main.append(error, createButton(french ? "Réessayer" : "Retry", refresh));
    return;
  }

  if (state.status === "empty") {
    const empty = document.createElement("p");
    empty.textContent = french
      ? "Aucun fichier CSV, TSV, Parquet ou DuckDB dans data/."
      : "No CSV, TSV, Parquet, or DuckDB file in data/.";
    main.append(empty);
    return;
  }

  const header = document.createElement("header");
  const refreshButton = createButton(french ? "Actualiser" : "Refresh", refresh);
  header.append(refreshButton);
  main.append(header);

  const files = document.createElement("p");
  files.textContent = state.data.files.join(", ");
  main.append(files);

  const label = document.createElement("label");
  label.htmlFor = "sql";
  label.textContent = french ? "Requête DuckDB" : "DuckDB query";
  const editor = document.createElement("textarea");
  editor.id = "sql";
  editor.value = sql;
  editor.addEventListener("input", () => { sql = editor.value; });
  main.append(label, editor, createButton(french ? "Exécuter" : "Run", runQuery));

  if (state.error) {
    const error = document.createElement("p");
    error.setAttribute("role", "alert");
    error.textContent = state.error;
    main.append(error);
  }

  for (const [index, dataset] of (result ? [result] : state.data.datasets).entries()) {
    const section = document.createElement("section");
    const title = document.createElement("h2");
    title.textContent = dataset.name ?? (french ? "Résultat de la requête" : "Query result");
    section.append(title);
    if (result?.truncated) {
      const notice = document.createElement("p");
      notice.setAttribute("role", "status");
      notice.textContent = french
        ? \`Résultats limités aux \${result.maxRows} premières lignes.\`
        : \`Results limited to the first \${result.maxRows} rows.\`;
      section.append(notice);
    }
    if (dataset.error) {
      const error = document.createElement("p");
      error.setAttribute("role", "alert");
      error.textContent = dataset.error;
      section.append(error);
    } else {
      const rows = document.createElement("pre");
      rows.textContent = JSON.stringify(dataset.rows, null, 2);
      section.append(rows);
    }
    section.dataset.index = String(index);
    main.append(section);
  }
}

function createButton(label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function refresh() {
  if (vscode) {
    if (activeRequestId) {
      vscode.postMessage({ command: "cancelQuery", requestId: activeRequestId });
      activeRequestId = undefined;
    }
    state = { ...state, status: "loading", error: "" };
    render();
    vscode.postMessage({ command: "refresh" });
  } else {
    result = null;
    state = { status: "ready", data: browserData, error: "" };
    render();
  }
}

function runQuery() {
  state = { ...state, error: "" };
  if (vscode) {
    if (activeRequestId) {
      vscode.postMessage({ command: "cancelQuery", requestId: activeRequestId });
    }
    activeRequestId = nextRequestId();
    vscode.postMessage({ command: "runQuery", requestId: activeRequestId, sql, force: true });
  } else {
    result = {
      name: "Browser preview (sample data)",
      columns: browserData.datasets[0].columns,
      rows: browserData.datasets[0].rows
    };
    render();
  }
}

window.addEventListener("message", (event) => {
  const message = event.data;
  if (message.command === "initData") {
    const datasets = message.data?.datasets ?? [];
    state = { status: datasets.length > 0 ? "ready" : "empty", data: message.data, error: "" };
    result = null;
    render();
  } else if (message.command === "dashboardError") {
    state = { status: "error", data: null, error: message.error };
    render();
  } else if (message.command === "queryResult") {
    if (message.requestId !== activeRequestId) return;
    activeRequestId = undefined;
    result = {
      name: french ? "Résultat de la requête" : "Query result",
      columns: message.columns,
      rows: message.rows,
      truncated: message.truncated,
      maxRows: message.maxRows
    };
    render();
  } else if (message.command === "queryError") {
    if (message.requestId !== activeRequestId) return;
    activeRequestId = undefined;
    state = { ...state, error: message.error };
    render();
  }
});

render();
window.addEventListener("beforeunload", () => {
  if (vscode && activeRequestId) {
    vscode.postMessage({ command: "cancelQuery", requestId: activeRequestId });
  }
});
if (vscode) {
  vscode.postMessage({ command: "ready" });
} else {
  state = { status: "ready", data: browserData, error: "" };
  render();
}
`;
}

function skillGuide(title: string, framework: DashboardFramework): string {
  const frameworkName = framework === "react" ? "React" : "HTML, CSS et JavaScript natifs";
  const sourceGuide = framework === "react"
    ? "Les sources React se trouvent dans `src/App.jsx` et `src/style.css`."
    : "Les fichiers prêts à l’emploi se trouvent dans `vue/index.html`, `vue/app.js` et `vue/style.css`. L’interface utilise les API DOM natives, sans framework JavaScript ni outil de build.";
  const workflowGuide = framework === "react"
    ? `- \`npm install\` installe React, Vite et le plugin React.
- \`npm run dev\` démarre le dashboard dans un navigateur.
- \`npm run build\` produit \`vue/index.html\`, utilisé par l’extension.
- \`npm run watch\` reconstruit le dashboard à chaque changement ; la Webview active se recharge automatiquement.`
    : `Aucune installation ni compilation n’est nécessaire : l’extension charge directement \`vue/index.html\`. Ouvrez ce fichier dans un navigateur pour la prévisualisation ; \`acquireVsCodeApi()\` est détecté uniquement dans la Webview VS Code.`;
  return `# ${title} — guide de développement

Ce dashboard utilise ${frameworkName}. ${sourceGuide}${framework === "react" ? " Le build est écrit dans `vue/`, que l’extension VS Code charge dans une Webview." : " L’extension VS Code charge ces fichiers statiques depuis `vue/` dans une Webview."}

## Sources de données

Par défaut, les fichiers CSV, TSV, Parquet et DuckDB directement placés dans \`data/\` sont utilisés. Pour choisir des sources externes, ajoutez une propriété \`dataSources\` au \`package.json\` :

\`\`\`json
{
  "dataSources": [
    { "name": "warehouse", "type": "duckdb", "path": "../shared/warehouse.duckdb" },
    { "name": "sales", "type": "csv", "path": "../exports/sales.csv" }
  ]
}
\`\`\`

Les chemins relatifs sont résolus depuis la racine du dashboard. Dès que la propriété \`dataSources\` existe, elle est prioritaire et le dossier \`data/\` n’est pas parcouru. Supprimez cette propriété pour revenir au mode automatique.

Les noms SQL dépendent de la configuration : les fichiers CSV/TSV/Parquet sont exposés comme vues portant le nom de la source, et les bases DuckDB sont attachées sous leur alias. Vérifiez le nom réel des tables et colonnes avant de construire une requête. Dans une base DuckDB, vous pouvez inspecter les tables avec \`SHOW ALL TABLES\`; les colonnes d’une table se vérifient avec \`DESCRIBE SELECT * FROM "warehouse".main."ma_table"\`.

La propriété facultative \`expectedSchema\` de \`package.json\` permet à la commande **Diagnostiquer le tableau de bord** de détecter les changements qui casseraient les requêtes. Déclarez uniquement les jeux de données et colonnes réellement utilisés :

\`\`\`json
{
  "dataSources": [
    { "name": "sales", "type": "csv", "path": "../exports/sales.csv" },
    { "name": "warehouse", "type": "duckdb", "path": "../shared/warehouse.duckdb" }
  ],
  "expectedSchema": [
    { "dataset": "sales", "columns": ["order_id", "customer_id", "amount"] },
    { "dataset": "warehouse: customers", "columns": ["customer_id", "name"] }
  ]
}
\`\`\`

\`dataset\` doit correspondre au nom affiché par le diagnostic : une vue CSV/TSV/Parquet utilise l’alias de source; une table DuckDB utilise \`<alias de source>: <nom de table>\`. Par exemple, \`warehouse: customers\` désigne la table \`customers\` de la source DuckDB \`warehouse\`. Sans \`expectedSchema\`, le diagnostic liste les schémas découverts sans les comparer. Si une source ne peut pas être inspectée, ses vérifications sont ignorées, et non signalées comme des éléments manquants.

## Démarrage

${workflowGuide}

## Communication navigateur / VS Code

La présence de \`acquireVsCodeApi()\` indique l’exécution dans une Webview VS Code. Appelez cette fonction une seule fois et conservez son résultat. Dans le navigateur, utilisez un pont facultatif ou des données de démonstration : ne supposez pas que l’API VS Code existe.

Dans la Webview, écoutez les messages \`window.addEventListener("message", ...)\` et envoyez les commandes avec \`vscode.postMessage(...)\`. Appelez \`acquireVsCodeApi()\` une seule fois. Envoyez \`{ command: "ready" }\` après l’installation du gestionnaire d’événements. L’extension répond avec \`{ command: "initData", data }\`. La commande \`refresh\` recharge les données et \`runQuery\` exécute une requête DuckDB ; les réponses sont \`queryResult\` ou \`queryError\`.

La communication est bidirectionnelle : l’extension envoie les données et résultats à la Webview, et l’interface demande des actualisations ou des requêtes à l’extension. Chaque \`runQuery\` doit avoir un \`requestId\` unique. Les résultats incluent \`columns\`, \`rows\`, \`truncated\` et \`maxRows\`; les erreurs arrivent dans \`queryError\` avec le même \`requestId\`. Affichez les erreurs de requête et gardez les erreurs distinctes d’un résultat vide ou d’un aperçu. Ignorez les réponses dont le \`requestId\` ne correspond plus à la requête active.

Le paramètre \`f4datadashb.maxRows\` vaut \`0\` par défaut, donc une requête peut renvoyer toutes ses lignes. Une valeur de \`1\` à \`100000\` borne chaque réponse; \`truncated: true\` signifie que d’autres lignes existent. Les gros résultats illimités peuvent consommer beaucoup de mémoire et ralentir VS Code. Préférez les agrégations DuckDB ou la pagination; pour paginer, utilisez un tri stable avec une clé unique et un \`LIMIT\`, puis demandez la page suivante plutôt que de conserver tout le jeu de données dans l’état du front-end. Annulez une requête remplacée ou devenue inutile avec \`{ command: "cancelQuery", requestId }\`.

Une table ou une colonne renommée ou supprimée rend les requêtes qui la référencent invalides : DuckDB répond par \`queryError\`. Ne supposez pas que le schéma reste constant; inspectez-le à nouveau, adaptez la requête et proposez une action de réessai. Si la source change pendant l’utilisation, l’extension invalide ses caches et actualise l’aperçu quand le changement est détecté. Avec une copie locale activée, l’interface continue d’utiliser l’instantané courant jusqu’à ce que l’utilisateur choisisse **Mettre à jour la copie locale**.

## États d’interface obligatoires

Toute vue de données doit présenter clairement ces quatre états :

1. **Chargement** : requête ou initialisation en cours; indiquez l’activité et évitez les doubles soumissions.
2. **Erreur** : erreur de lecture ou de requête affichée clairement avec une action de récupération (réessayer, actualiser ou corriger la requête).
3. **Vide** : aucune donnée disponible, avec une indication sur la manière d’en ajouter.
4. **Nominal** : visualisation des données et accès aux actions utiles.

Conservez ces états lors de toute évolution du dashboard, y compris pour les vues alimentées par une requête utilisateur. Distinguez une table absente, une requête sans résultat et l’absence de fichiers sources. Pour les résultats tronqués, signalez la limite et fournissez une manière de parcourir les pages. Rendez les contrôles clavier accessibles, étiquetez les champs de requête, et évitez de bloquer l’interface pendant les traitements.
`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character] ?? character);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dashboardCopyTarget(dashboard: DashboardInfo, selectedRoot: string): string {
  const suffix = createHash("sha256")
    .update(path.resolve(dashboard.path))
    .digest("hex")
    .slice(0, 8);
  return path.resolve(selectedRoot, `${sanitizeDirectoryName(dashboard.displayName)}-${suffix}`);
}

function dataFilesOverride(copy: UserDataCopy): DataFilesOverride {
  return {
    rootPath: copy.targetRoot,
    files: copy.files.map(({ source, copyPath }) => ({
      ...source,
      path: copyPath
    }))
  };
}

function diagnosticError(t: Translator, error: string | undefined): string {
  return error === "no-data-files" ? t("diagnosticsNoDataFiles") : error ?? "";
}

function getDashboardPathArgument(argument: unknown): string | undefined {
  if (typeof argument === "string" && argument.trim()) {
    return argument;
  }
  if (typeof argument !== "object" || argument === null) {
    return undefined;
  }
  if ("dashboard" in argument) {
    const dashboard = argument.dashboard;
    return typeof dashboard === "object" &&
      dashboard !== null &&
      "path" in dashboard &&
      typeof dashboard.path === "string"
      ? dashboard.path
      : undefined;
  }
  return "path" in argument && typeof argument.path === "string"
    ? argument.path
    : undefined;
}
