import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  DuckDbRuntimeOptions,
  DataFilesOverride,
  DuckDbService,
  InitialData,
  isRelevantDataChange
} from "./duckdbService";
import { DashboardEntry, resolveDashboardEntry } from "./dashboardService";
import { MessageKey, translate } from "./i18n";
import {
  InsufficientCopySpaceError,
  LocalCopyLease,
  LocalCopyService,
  readLocalCopyOptions
} from "./localCopyService";

export const DASHBOARD_WEBVIEW_TYPE = "f4datadashb.dashboard";

/** Key under which the injected script stores which dashboard a tab shows, for restoring it. */
const RESTORE_STATE_KEY = "__f4datadashbRestore";

/** Returns the dashboard path saved in a tab's webview state, if any. */
export function readDashboardRestoreState(state: unknown): string | undefined {
  if (typeof state !== "object" || state === null || !(RESTORE_STATE_KEY in state)) {
    return undefined;
  }
  const marker = (state as Record<string, unknown>)[RESTORE_STATE_KEY];
  const dashboardPath = typeof marker === "object" && marker !== null
    ? (marker as Record<string, unknown>).dashboardPath
    : undefined;
  return typeof dashboardPath === "string" && dashboardPath ? dashboardPath : undefined;
}

/**
 * Script injected before the dashboard's own scripts. acquireVsCodeApi() may be called only once
 * per page, so it calls it, records the dashboard path in the webview state (which VS Code hands
 * back when restoring the tab), and gives the dashboard the same API object on every call. The
 * dashboard's own getState/setState keep working and never see the extension's marker.
 */
export function restoreBootstrapScript(dashboardPath: string): string {
  const marker = JSON.stringify({ dashboardPath }).replace(/</g, "\\u003c");
  return `(() => {
  const acquire = window.acquireVsCodeApi;
  if (typeof acquire !== "function") { return; }
  const api = acquire();
  const key = ${JSON.stringify(RESTORE_STATE_KEY)};
  const marker = ${marker};
  const saved = api.getState();
  let userState = saved && typeof saved === "object" && key in saved ? saved.user : saved;
  const save = () => api.setState({ [key]: marker, user: userState });
  save();
  const wrapped = Object.freeze({
    postMessage: (message) => api.postMessage(message),
    getState: () => userState,
    setState: (state) => { userState = state; save(); return state; }
  });
  window.acquireVsCodeApi = () => wrapped;
})();`;
}

export class DashboardWebviewManager {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly openingPanels = new Map<string, Promise<void>>();
  private readonly dataOverrideUpdaters = new Map<
    string,
    (override: DataFilesOverride | undefined) => Promise<void>
  >();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly duckDb: DuckDbService,
    private readonly language: string,
    private readonly localCopies: LocalCopyService
  ) {}

  /**
   * Opens (or reveals) the dashboard's tab. `restoredPanel` is a tab VS Code recreated after a
   * reload: it is reused instead of creating a new one, and disposed if the dashboard is already open.
   */
  async open(
    dashboardPath: string,
    title: string,
    dataFilesOverride?: DataFilesOverride,
    skipAutomaticCopy = false,
    restoredPanel?: vscode.WebviewPanel
  ): Promise<void> {
    const resolvedPath = path.resolve(dashboardPath);
    const existingPanel = this.panels.get(resolvedPath);
    if ((existingPanel || this.openingPanels.has(resolvedPath)) && restoredPanel) {
      restoredPanel.dispose();
    }
    if (existingPanel) {
      if (dataFilesOverride || skipAutomaticCopy) {
        await this.dataOverrideUpdaters.get(resolvedPath)?.(dataFilesOverride);
      }
      existingPanel.title = title;
      existingPanel.reveal(vscode.ViewColumn.Active);
      return;
    }

    const openingPanel = this.openingPanels.get(resolvedPath);
    if (openingPanel) {
      await openingPanel;
      const panel = this.panels.get(resolvedPath);
      panel?.reveal(vscode.ViewColumn.Active);
      return;
    }

    const opening = this.createPanel(resolvedPath, title, dataFilesOverride, skipAutomaticCopy, restoredPanel);
    this.openingPanels.set(resolvedPath, opening);
    try {
      await opening;
    } finally {
      if (this.openingPanels.get(resolvedPath) === opening) {
        this.openingPanels.delete(resolvedPath);
      }
    }
  }

  async updateDataCopy(
    dashboardPath: string,
    dataFilesOverride: DataFilesOverride | undefined,
    reveal = false
  ): Promise<void> {
    const resolvedPath = path.resolve(dashboardPath);
    const updater = this.dataOverrideUpdaters.get(resolvedPath);
    if (updater) {
      await updater(dataFilesOverride);
    }
    if (reveal) {
      this.panels.get(resolvedPath)?.reveal(vscode.ViewColumn.Active);
    }
  }

  private async createPanel(
    resolvedPath: string,
    title: string,
    initialDataFilesOverride?: DataFilesOverride,
    skipAutomaticCopy = false,
    restoredPanel?: vscode.WebviewPanel
  ): Promise<void> {
    const vuePath = path.join(resolvedPath, "vue");
    const dataPath = path.join(resolvedPath, "data");
    const entry = resolveDashboardEntry(resolvedPath);
    if (!entry.entryPath) {
      throw new Error(translate(this.language, "dashboardNotReady"));
    }
    if (entry.issue) {
      void vscode.window.showWarningMessage(describeEntryIssue(this.language, entry));
    }
    const databaseOptions = readDuckDbRuntimeOptions();
    const previewRows = readPreviewRows();
    const maxRows = readMaxRows();
    const pauseWhenHidden = readPauseWhenHidden();
    let activeCopy = skipAutomaticCopy || initialDataFilesOverride
      ? undefined
      : await this.prepareLocalCopy(resolvedPath);
    let activeDataFilesOverride = initialDataFilesOverride;
    let activeDataPath = initialDataFilesOverride?.rootPath ?? activeCopy?.dataPath;
    let databaseLease = databaseOptions.reuseInstance
      ? this.duckDb.retainDashboard(resolvedPath, activeDataPath, activeDataFilesOverride)
      : undefined;
    let panel: vscode.WebviewPanel;
    try {
      const webviewOptions: vscode.WebviewOptions = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.file(vuePath), vscode.Uri.file(dataPath)]
      };
      if (restoredPanel) {
        panel = restoredPanel;
        panel.webview.options = webviewOptions;
        panel.title = title;
      } else {
        panel = vscode.window.createWebviewPanel(
          DASHBOARD_WEBVIEW_TYPE,
          title,
          vscode.ViewColumn.One,
          webviewOptions
        );
      }
      panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "media", "icon.png");
    } catch (error) {
      await databaseLease?.dispose();
      await activeCopy?.dispose();
      throw error;
    }
    this.panels.set(resolvedPath, panel);
    let ready = false;
    let disposed = false;
    const activeQueries = new Map<string, AbortController>();
    let refreshAfterReveal = false;
    let copyUpdateAfterReveal = false;

    const vueWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(vuePath), "**/*")
    );
    let dataWatchers: vscode.FileSystemWatcher[] = [];
    let dataWatcherSubscriptions: vscode.Disposable[] = [];

    const updateHtml = (): void => {
      try {
        try {
          panel.webview.html = this.renderHtml(panel.webview, resolvedPath);
        } catch (error) {
          panel.dispose();
          throw error;
        }
      } catch (error) {
        void this.sendError(panel.webview, error);
      }
    };

    const sendInitialData = async (force: boolean): Promise<void> => {
      try {
        const data = await this.duckDb.loadInitialData(
          resolvedPath,
          force,
          activeDataPath,
          databaseOptions,
          previewRows,
          activeDataFilesOverride
        );
        await postHostMessage(panel.webview, { command: "initData", data });
      } catch (error) {
        await this.sendError(panel.webview, error);
      }
    };

    const invalidateData = async (): Promise<void> => {
      try {
        cancelActiveQueries();
        await this.duckDb.invalidate(resolvedPath, activeDataPath, activeDataFilesOverride);
        if (ready) {
          await sendInitialData(true);
        }
      } catch (error) {
        await this.sendError(panel.webview, error);
      }
    };

    const cancelActiveQueries = (): void => {
      for (const controller of activeQueries.values()) {
        controller.abort();
      }
    };

    const refreshLocalCopy = async (): Promise<void> => {
      const nextCopy = await this.prepareLocalCopy(resolvedPath, true);
      if (!nextCopy || disposed) {
        await nextCopy?.dispose();
        return;
      }
      cancelActiveQueries();
      await this.duckDb.invalidate(resolvedPath);
      await databaseLease?.dispose();
      const previousCopy = activeCopy;
      activeCopy = nextCopy;
      activeDataPath = nextCopy.dataPath;
      activeDataFilesOverride = undefined;
      databaseLease = databaseOptions.reuseInstance
        ? this.duckDb.retainDashboard(resolvedPath, activeDataPath)
        : undefined;
      await previousCopy?.dispose();
      refreshDataWatchers();
      if (ready) {
        await sendInitialData(true);
      }
    };

    let sourceChangeTimer: NodeJS.Timeout | undefined;
    let updatePromptOpen = false;
    const sourceWatcher = activeCopy
      ? vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(dataPath), "**/*")
      )
      : undefined;
    const promptForCopyUpdate = async (): Promise<void> => {
      if (!activeCopy || updatePromptOpen || disposed) {
        return;
      }
      updatePromptOpen = true;
      try {
        const action = await vscode.window.showInformationMessage(
          translate(this.language, "localCopySourceChanged"),
          translate(this.language, "updateLocalCopy")
        );
        if (action === translate(this.language, "updateLocalCopy")) {
          await refreshLocalCopy();
        }
      } finally {
        updatePromptOpen = false;
      }
    };
    const scheduleCopyUpdatePrompt = (uri: vscode.Uri): void => {
      if (!isRelevantDataChange(uri.fsPath)) {
        return;
      }
      if (pauseWhenHidden && !panel.visible) {
        copyUpdateAfterReveal = true;
        return;
      }
      if (sourceChangeTimer) {
        clearTimeout(sourceChangeTimer);
      }
      sourceChangeTimer = setTimeout(() => {
        void promptForCopyUpdate().catch((error: unknown) => {
          void vscode.window.showErrorMessage(
            translate(this.language, "localCopyFailed", errorMessage(error))
          );
        });
      }, 1000);
    };

    let dataChangeTimer: NodeJS.Timeout | undefined;
    const scheduleDataRefresh = (uri: vscode.Uri): void => {
      if (!isRelevantDataChange(uri.fsPath)) {
        return;
      }
      if (dataChangeTimer) {
        clearTimeout(dataChangeTimer);
      }
      dataChangeTimer = setTimeout(() => {
        if (pauseWhenHidden && !panel.visible) {
          refreshAfterReveal = true;
          cancelActiveQueries();
          return;
        }
        void invalidateData();
      }, 1000);
    };

    const refreshDataWatchers = (): void => {
      for (const subscription of dataWatcherSubscriptions) {
        subscription.dispose();
      }
      for (const watcher of dataWatchers) {
        watcher.dispose();
      }
      dataWatcherSubscriptions = [];
      dataWatchers = this.duckDb.getDataWatchPatterns(
        resolvedPath,
        activeDataPath,
        activeDataFilesOverride
      ).map(({ basePath, pattern }) => vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(basePath), pattern)
      ));
      dataWatcherSubscriptions = dataWatchers.flatMap((watcher) => [
        watcher.onDidChange(scheduleDataRefresh),
        watcher.onDidCreate(scheduleDataRefresh),
        watcher.onDidDelete(scheduleDataRefresh)
      ]);
    };

    refreshDataWatchers();
    const updateDataCopy = async (nextOverride: DataFilesOverride | undefined): Promise<void> => {
      cancelActiveQueries();
      await this.duckDb.invalidate(resolvedPath, activeDataPath, activeDataFilesOverride);
      await databaseLease?.dispose();
      await activeCopy?.dispose();
      activeCopy = undefined;
      activeDataFilesOverride = nextOverride;
      activeDataPath = nextOverride?.rootPath;
      databaseLease = databaseOptions.reuseInstance
        ? this.duckDb.retainDashboard(resolvedPath, activeDataPath, activeDataFilesOverride)
        : undefined;
      refreshDataWatchers();
      if (ready) {
        await sendInitialData(true);
      }
    };
    this.dataOverrideUpdaters.set(resolvedPath, updateDataCopy);

    const visibilityWatcher = panel.onDidChangeViewState(({ webviewPanel }) => {
      if (!pauseWhenHidden) {
        return;
      }
      if (!webviewPanel.visible) {
        cancelActiveQueries();
        return;
      }
      if (refreshAfterReveal) {
        refreshAfterReveal = false;
        void invalidateData();
      }
      if (copyUpdateAfterReveal) {
        copyUpdateAfterReveal = false;
        void promptForCopyUpdate();
      }
    });

    const subscriptions: vscode.Disposable[] = [
      vueWatcher,
      visibilityWatcher,
      ...(sourceWatcher ? [sourceWatcher] : []),
      vueWatcher.onDidChange(updateHtml),
      vueWatcher.onDidCreate(updateHtml),
      vueWatcher.onDidDelete(updateHtml),
      ...(sourceWatcher ? [
        sourceWatcher.onDidChange((uri) => scheduleCopyUpdatePrompt(uri)),
        sourceWatcher.onDidCreate((uri) => scheduleCopyUpdatePrompt(uri)),
        sourceWatcher.onDidDelete((uri) => scheduleCopyUpdatePrompt(uri))
      ] : []),
      panel.webview.onDidReceiveMessage(async (message: unknown) => {
        const request = parseWebviewMessage(message);
        if (!request) {
          console.warn("Ignoring malformed F4Data dashboard Webview message");
          return;
        }
        if (request.command === "ready") {
          ready = true;
          await sendInitialData(false);
          return;
        }
        if (request.command === "refresh") {
          cancelActiveQueries();
          await this.duckDb.invalidate(resolvedPath, activeDataPath, activeDataFilesOverride);
          await sendInitialData(true);
          return;
        }
        if (request.command === "cancelQuery") {
          activeQueries.get(request.requestId)?.abort();
          return;
        }
        if (request.command === "runQuery") {
          if (pauseWhenHidden && !panel.visible) {
            await postHostMessage(panel.webview, {
              command: "queryError",
              requestId: request.requestId,
              error: "Dashboard is hidden; query was not started."
            });
            return;
          }
          if (activeQueries.has(request.requestId)) {
            await postHostMessage(panel.webview, {
              command: "queryError",
              requestId: request.requestId,
              error: "A query with this requestId is already running."
            });
            return;
          }
          const controller = new AbortController();
          activeQueries.set(request.requestId, controller);
          try {
            const result = await this.duckDb.query(
              resolvedPath,
              request.sql,
              request.force === true,
              activeDataPath,
              databaseOptions,
              { maxRows, signal: controller.signal },
              activeDataFilesOverride
            );
            if (disposed || controller.signal.aborted) {
              return;
            }
            await postHostMessage(panel.webview, {
              command: "queryResult",
              requestId: request.requestId,
              columns: result.columns,
              rows: result.rows,
              truncated: result.truncated,
              maxRows: result.maxRows
            });
          } catch (error) {
            if (controller.signal.aborted || disposed) {
              return;
            }
            await postHostMessage(panel.webview, {
              command: "queryError",
              requestId: request.requestId,
              error: translate(this.language, "queryFailed", errorMessage(error))
            });
          } finally {
            if (activeQueries.get(request.requestId) === controller) {
              activeQueries.delete(request.requestId);
            }
          }
        }
      }),
      panel.onDidDispose(() => {
        disposed = true;
        if (this.panels.get(resolvedPath) === panel) {
          this.panels.delete(resolvedPath);
        }
        if (this.dataOverrideUpdaters.get(resolvedPath) === updateDataCopy) {
          this.dataOverrideUpdaters.delete(resolvedPath);
        }
        if (sourceChangeTimer) {
          clearTimeout(sourceChangeTimer);
        }
        cancelActiveQueries();
        if (dataChangeTimer) {
          clearTimeout(dataChangeTimer);
        }
        void (async () => {
          await databaseLease?.dispose();
          await activeCopy?.dispose();
        })().catch((error: unknown) => {
          void vscode.window.showErrorMessage(
            translate(this.language, "localCopyFailed", errorMessage(error))
          );
        });
        for (const subscription of subscriptions) {
          subscription.dispose();
        }
        for (const subscription of dataWatcherSubscriptions) {
          subscription.dispose();
        }
        for (const watcher of dataWatchers) {
          watcher.dispose();
        }
      })
    ];

    panel.webview.html = this.renderHtml(panel.webview, resolvedPath);
    this.context.subscriptions.push({
      dispose: () => {
        if (!disposed) {
          panel.dispose();
        }
      }
    });
  }

  private async prepareLocalCopy(
    dashboardPath: string,
    retry = false
  ): Promise<LocalCopyLease | undefined> {
    const options = readLocalCopyOptions(vscode.workspace.getConfiguration("f4datadashb"));
    if (options.mode === "off") {
      return undefined;
    }
    while (true) {
      try {
        return await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: translate(this.language, "preparingLocalCopy"),
          cancellable: true
        }, (progress, token) => this.localCopies.prepare(
          dashboardPath,
          options,
          {
            report: (message, increment) => progress.report({ message, increment })
          },
          token
        ));
      } catch (error) {
        if (error instanceof InsufficientCopySpaceError) {
          void vscode.window.showErrorMessage(translate(
            this.language,
            "localCopyInsufficientSpace",
            formatBytes(error.requiredBytes),
            formatBytes(error.availableBytes)
          ));
          return undefined;
        }
        const retryAction = translate(this.language, "retryLocalCopy");
        const fallbackAction = translate(this.language, "useNetworkSource");
        const action = await vscode.window.showErrorMessage(
          translate(this.language, "localCopyFailed", errorMessage(error)),
          retryAction,
          fallbackAction
        );
        if (action !== retryAction || retry) {
          return undefined;
        }
        retry = true;
      }
    }
  }

  private renderHtml(webview: vscode.Webview, dashboardPath: string): string {
    const { entryPath } = resolveDashboardEntry(dashboardPath);
    if (!entryPath) {
      throw new Error(translate(this.language, "dashboardNotReady"));
    }
    const vueUri = vscode.Uri.file(path.join(dashboardPath, "vue"));
    const entryDirectoryUri = vscode.Uri.file(path.dirname(entryPath));
    const nonce = getNonce();
    let html = fs.readFileSync(entryPath, "utf8");
    html = html.replace(/(src|href)=["']([^"']+)["']/gi, (match, attribute: string, resource: string) => {
      if (/^(?:[a-z]+:|#|\/\/)/i.test(resource)) {
        return match;
      }
      // "/x" is relative to vue/; "x" and "./x" are relative to the entry file's own folder.
      const decoded = decodeURIComponent(resource);
      const baseUri = decoded.startsWith("/") ? vueUri : entryDirectoryUri;
      const relativePath = decoded.replace(/^\.?\//, "").replace(/^\/+/, "");
      const resourceUri = webview.asWebviewUri(vscode.Uri.joinPath(baseUri, relativePath));
      return `${attribute}="${resourceUri.toString()}"`;
    });
    html = html.replace(/<script(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${nonce}"$1>`);
    const restoreScript = `<script nonce="${nonce}">${restoreBootstrapScript(dashboardPath)}</script>`;

    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: https:`,
      `font-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src ${webview.cspSource} 'nonce-${nonce}'`,
      `connect-src ${webview.cspSource} https:`
    ].join("; ");
    const cspElement = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
    // The restore script must run before any dashboard script, so it goes first in <head>.
    return /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (head) => `${head}\n${cspElement}\n${restoreScript}`)
      : `${cspElement}${restoreScript}${html}`;
  }

  private async sendError(webview: vscode.Webview, error: unknown): Promise<void> {
    await postHostMessage(webview, {
      command: "dashboardError",
      error: translate(this.language, "dashboardOperationFailed", errorMessage(error))
    });
  }
}

type DashboardWebviewRequest =
  | { command: "ready" }
  | { command: "refresh" }
  | { command: "cancelQuery"; requestId: string }
  | { command: "runQuery"; requestId: string; sql: string; force?: boolean };

type DashboardWebviewResponse =
  | { command: "initData"; data: InitialData }
  | {
    command: "queryResult";
    requestId: string;
    columns: string[];
    rows: Record<string, unknown>[];
    truncated: boolean;
    maxRows: number;
  }
  | { command: "queryError"; requestId: string; error: string }
  | { command: "dashboardError"; error: string };

function postHostMessage(
  webview: vscode.Webview,
  message: DashboardWebviewResponse
): Thenable<boolean> {
  return webview.postMessage(message);
}

function parseWebviewMessage(value: unknown): DashboardWebviewRequest | undefined {
  if (typeof value !== "object" || value === null || !("command" in value)) {
    return undefined;
  }
  const message = value as Record<string, unknown>;
  if (message.command === "ready" || message.command === "refresh") {
    return { command: message.command };
  }
  if (message.command === "cancelQuery") {
    return typeof message.requestId === "string" &&
      message.requestId.length > 0 &&
      message.requestId.length <= 128
      ? { command: "cancelQuery", requestId: message.requestId }
      : undefined;
  }
  if (
    message.command === "runQuery" &&
    typeof message.sql === "string" &&
    message.sql.length <= 1_000_000 &&
    (message.force === undefined || typeof message.force === "boolean") &&
    (
      message.requestId === undefined ||
      typeof message.requestId === "string" &&
        message.requestId.length > 0 &&
        message.requestId.length <= 128
    )
  ) {
    return {
      command: "runQuery",
      requestId: typeof message.requestId === "string"
        ? message.requestId
        : `legacy-${randomBytes(12).toString("hex")}`,
      sql: message.sql,
      force: message.force
    };
  }
  return undefined;
}

function getNonce(): string {
  return randomBytes(16).toString("base64");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readDuckDbRuntimeOptions(): DuckDbRuntimeOptions {
  const configuration = vscode.workspace.getConfiguration("f4datadashb");
  const reuseInstance = configuration.get<unknown>("reuseDuckDbInstance", false);
  const idleReleaseSeconds = configuration.get<unknown>("duckdbIdleReleaseSeconds", 120);
  const maxConcurrency = configuration.get<unknown>("duckdbMaxConcurrency", 4);
  if (typeof reuseInstance !== "boolean") {
    throw new Error("f4datadashb.reuseDuckDbInstance must be a boolean");
  }

  if (typeof idleReleaseSeconds !== "number" || !Number.isInteger(idleReleaseSeconds) || idleReleaseSeconds < 0) {
    throw new Error("f4datadashb.duckdbIdleReleaseSeconds must be a non-negative integer");
  }
  if (typeof maxConcurrency !== "number" || !Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error("f4datadashb.duckdbMaxConcurrency must be a positive integer");
  }
  return { reuseInstance, idleReleaseSeconds, maxConcurrency };
}

function readPreviewRows(): number {
  const value = vscode.workspace.getConfiguration("f4datadashb").get<unknown>("previewRows", 100);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error("f4datadashb.previewRows must be a non-negative integer");
  }
  return value;
}

function readMaxRows(): number {
  const value = vscode.workspace.getConfiguration("f4datadashb").get<unknown>("maxRows", 0);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100_000) {
    throw new Error("f4datadashb.maxRows must be 0 (unlimited) or an integer between 1 and 100000");
  }
  return value;
}

function readPauseWhenHidden(): boolean {
  const value = vscode.workspace.getConfiguration("f4datadashb").get<unknown>("pauseWhenHidden", false);
  if (typeof value !== "boolean") {
    throw new Error("f4datadashb.pauseWhenHidden must be a boolean");
  }
  return value;
}

export function describeEntryIssue(language: string, entry: DashboardEntry): string {
  const declared = typeof entry.declared === "string" ? entry.declared : JSON.stringify(entry.declared);
  const key: MessageKey = entry.issue === "missing"
    ? "htmlEntryMissing"
    : entry.issue === "outside-vue"
      ? "htmlEntryOutsideVue"
      : "htmlEntryInvalid";
  const issue = translate(language, key, declared ?? String(entry.declared));
  return entry.entryPath
    ? `${issue} ${translate(language, "htmlEntryFallback")}`
    : issue;
}
