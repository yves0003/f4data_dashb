import * as fs from "node:fs";
import * as path from "node:path";

export interface DashboardInfo {
  path: string;
  displayName: string;
  description: string;
}

export interface DashboardDocument {
  path: string;
  name: string;
}

export interface StoredDashboardsResult {
  dashboards: DashboardInfo[];
  retainedPaths: string[];
  unavailablePaths: string[];
  invalidCount: number;
  unavailableCount: number;
}

export function listDashboardDocuments(dashboardPath: string): DashboardDocument[] {
  const documentsPath = path.join(normalizePath(dashboardPath), "Documents");
  let directoryStat: fs.Stats;
  try {
    directoryStat = fs.statSync(documentsPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
  if (!directoryStat.isDirectory()) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(documentsPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => ({
      name: entry.name,
      path: path.join(documentsPath, entry.name)
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function normalizePath(value: string): string {
  return path.normalize(path.resolve(value));
}

export const DEFAULT_DASHBOARD_ENTRY = "index.html";

/** Why the `htmlEntry` declared in package.json could not be used. */
export type DashboardEntryIssue = "invalid-value" | "outside-vue" | "missing";

export interface DashboardEntry {
  /** Absolute path of the HTML file to load, or undefined when no usable file exists. */
  entryPath: string | undefined;
  /** Raw `htmlEntry` value from package.json, when one is declared. */
  declared: unknown;
  /** Set when `htmlEntry` is declared but unusable; the default entry is used instead if it exists. */
  issue?: DashboardEntryIssue;
}

/** Result of checking the declared `htmlEntry` value, before looking at the file system. */
type DeclaredEntryCheck = { candidate: string } | { issue: DashboardEntryIssue } | undefined;

function checkDeclaredEntry(declared: unknown, vuePath: string): DeclaredEntryCheck {
  if (declared === undefined) {
    return undefined;
  }
  if (typeof declared !== "string" || !declared.trim()) {
    return { issue: "invalid-value" };
  }
  const candidate = path.resolve(vuePath, declared.trim());
  if (path.isAbsolute(declared.trim()) || !isInside(candidate, vuePath)) {
    return { issue: "outside-vue" };
  }
  return { candidate };
}

/**
 * Resolves the HTML file a dashboard loads: `htmlEntry` from package.json (relative to `vue/`)
 * when it names an existing file inside `vue/`, otherwise `vue/index.html` when it exists.
 */
export function resolveDashboardEntry(
  folder: string,
  manifest: Record<string, unknown> = readManifestOrEmpty(folder)
): DashboardEntry {
  const dashboardPath = normalizePath(folder);
  const vuePath = path.join(dashboardPath, "vue");
  const defaultPath = path.join(vuePath, DEFAULT_DASHBOARD_ENTRY);
  const declared = manifest.htmlEntry;
  const fallback = (issue?: DashboardEntryIssue): DashboardEntry => ({
    entryPath: isExistingFileInside(defaultPath, vuePath, dashboardPath) ? defaultPath : undefined,
    declared,
    ...(issue ? { issue } : {})
  });

  const check = checkDeclaredEntry(declared, vuePath);
  if (!check) {
    return fallback();
  }
  if ("issue" in check) {
    return fallback(check.issue);
  }
  if (!isExistingFileInside(check.candidate, vuePath, dashboardPath)) {
    return fallback("missing");
  }
  return { entryPath: check.candidate, declared };
}

async function resolveDashboardEntryAsync(
  dashboardPath: string,
  manifest: Record<string, unknown>
): Promise<DashboardEntry> {
  const vuePath = path.join(dashboardPath, "vue");
  const defaultPath = path.join(vuePath, DEFAULT_DASHBOARD_ENTRY);
  const declared = manifest.htmlEntry;
  const fallback = async (issue?: DashboardEntryIssue): Promise<DashboardEntry> => ({
    entryPath: await isExistingFileInsideAsync(defaultPath, vuePath, dashboardPath) ? defaultPath : undefined,
    declared,
    ...(issue ? { issue } : {})
  });

  const check = checkDeclaredEntry(declared, vuePath);
  if (!check) {
    return fallback();
  }
  if ("issue" in check) {
    return fallback(check.issue);
  }
  if (!await isExistingFileInsideAsync(check.candidate, vuePath, dashboardPath)) {
    return fallback("missing");
  }
  return { entryPath: check.candidate, declared };
}

export function readDashboard(folder: string): DashboardInfo {
  const dashboardPath = normalizePath(folder);
  const packagePath = path.join(dashboardPath, "package.json");
  const dataPath = path.join(dashboardPath, "data");
  const vuePath = path.join(dashboardPath, "vue");
  if (!fs.statSync(dashboardPath).isDirectory()
    || !isRequiredPath(packagePath, dashboardPath, (stats) => stats.isFile())
    || !isRequiredPath(dataPath, dashboardPath, (stats) => stats.isDirectory())
    || !isRequiredPath(vuePath, dashboardPath, (stats) => stats.isDirectory())) {
    throw new Error("invalid-dashboard");
  }

  const manifest = readManifest(packagePath);
  if (!resolveDashboardEntry(dashboardPath, manifest).entryPath) {
    throw new Error("invalid-dashboard");
  }
  return toDashboardInfo(dashboardPath, manifest);
}

/** Same checks as {@link readDashboard}, without blocking the extension host on slow file systems. */
async function readDashboardFromDisk(dashboardPath: string): Promise<DashboardInfo> {
  const packagePath = path.join(dashboardPath, "package.json");
  const dataPath = path.join(dashboardPath, "data");
  const vuePath = path.join(dashboardPath, "vue");
  if (!(await fs.promises.stat(dashboardPath)).isDirectory()
    || !await isRequiredPathAsync(packagePath, dashboardPath, (stats) => stats.isFile())
    || !await isRequiredPathAsync(dataPath, dashboardPath, (stats) => stats.isDirectory())
    || !await isRequiredPathAsync(vuePath, dashboardPath, (stats) => stats.isDirectory())) {
    throw new Error("invalid-dashboard");
  }

  const manifest = parseManifest(await fs.promises.readFile(packagePath, "utf8"));
  if (!(await resolveDashboardEntryAsync(dashboardPath, manifest)).entryPath) {
    throw new Error("invalid-dashboard");
  }
  return toDashboardInfo(dashboardPath, manifest);
}

/**
 * Reads still in progress, by dashboard path. A read on an unresponsive network share cannot be
 * cancelled; reusing it keeps repeated refreshes from piling up blocked file-system requests.
 */
const pendingDashboardReads = new Map<string, Promise<DashboardInfo>>();

function readDashboardShared(dashboardPath: string): Promise<DashboardInfo> {
  let pending = pendingDashboardReads.get(dashboardPath);
  if (!pending) {
    const read = readDashboardFromDisk(dashboardPath);
    pending = read;
    pendingDashboardReads.set(dashboardPath, read);
    const clear = (): void => {
      if (pendingDashboardReads.get(dashboardPath) === read) {
        pendingDashboardReads.delete(dashboardPath);
      }
    };
    read.then(clear, clear);
  }
  return pending;
}

/** Maximum time to wait for one dashboard folder before reporting it as temporarily unavailable. */
export const DASHBOARD_READ_TIMEOUT_MS = 5_000;

export class DashboardReadTimeoutError extends Error {
  constructor(readonly dashboardPath: string, timeoutMs: number) {
    super(`Reading ${dashboardPath} took longer than ${timeoutMs} ms`);
    this.name = "DashboardReadTimeoutError";
  }
}

export async function readDashboardAsync(
  folder: string,
  timeoutMs = DASHBOARD_READ_TIMEOUT_MS
): Promise<DashboardInfo> {
  const dashboardPath = normalizePath(folder);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DashboardReadTimeoutError(dashboardPath, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([readDashboardShared(dashboardPath), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Delays removing a stored dashboard that looks structurally invalid. While a network share is
 * still connecting, a folder can be reachable before its files are, so one invalid result is not
 * enough: the dashboard must be invalid on several checks spread over a minimum duration.
 */
export class InvalidDashboardTracker {
  private readonly observations = new Map<string, { firstSeenAt: number; checks: number }>();

  constructor(
    private readonly minChecks = 3,
    private readonly minDurationMs = 2 * 60_000
  ) {}

  /** Records an invalid result and returns true when the dashboard should now be removed. */
  confirmInvalid(dashboardPath: string, now = Date.now()): boolean {
    const observation = this.observations.get(dashboardPath) ?? { firstSeenAt: now, checks: 0 };
    observation.checks++;
    this.observations.set(dashboardPath, observation);
    const confirmed = observation.checks >= this.minChecks
      && now - observation.firstSeenAt >= this.minDurationMs;
    if (confirmed) {
      this.observations.delete(dashboardPath);
    }
    return confirmed;
  }

  clear(dashboardPath: string): void {
    this.observations.delete(dashboardPath);
  }
}

export interface ReadStoredDashboardsOptions {
  timeoutMs?: number;
  /** Without a tracker, an invalid dashboard is removed on the first invalid result. */
  invalidTracker?: InvalidDashboardTracker;
  now?: number;
}

export async function readStoredDashboards(
  storedPaths: readonly string[],
  options: ReadStoredDashboardsOptions = {}
): Promise<StoredDashboardsResult> {
  const uniquePaths = [...new Set(storedPaths.map(normalizePath))];
  const outcomes = await Promise.allSettled(
    uniquePaths.map((dashboardPath) => readDashboardAsync(dashboardPath, options.timeoutMs))
  );
  const dashboards: DashboardInfo[] = [];
  const retainedPaths: string[] = [];
  const unavailablePaths: string[] = [];
  let invalidCount = 0;
  const now = options.now ?? Date.now();

  outcomes.forEach((outcome, index) => {
    const dashboardPath = uniquePaths[index];
    if (outcome.status === "fulfilled") {
      options.invalidTracker?.clear(dashboardPath);
      dashboards.push(outcome.value);
      retainedPaths.push(outcome.value.path);
      return;
    }
    const removeNow = isDashboardValidationError(outcome.reason)
      && (!options.invalidTracker || options.invalidTracker.confirmInvalid(dashboardPath, now));
    if (removeNow) {
      invalidCount++;
    } else {
      retainedPaths.push(dashboardPath);
      unavailablePaths.push(dashboardPath);
    }
  });

  return {
    dashboards,
    retainedPaths,
    unavailablePaths,
    invalidCount,
    unavailableCount: unavailablePaths.length
  };
}

export function isDashboardValidationError(error: unknown): boolean {
  return error instanceof Error
    && (error.message === "invalid-dashboard" || error.message.startsWith("invalid-package:"));
}

export function isDashboard(folder: string): boolean {
  try {
    readDashboard(folder);
    return true;
  } catch {
    return false;
  }
}

export function findDashboards(selectedFolders: readonly string[]): DashboardInfo[] {
  const found = new Map<string, DashboardInfo>();
  for (const folder of selectedFolders) {
    const parentPath = normalizePath(folder);
    if (isDashboard(parentPath)) {
      const dashboard = readDashboard(parentPath);
      found.set(dashboard.path, dashboard);
      continue;
    }

    if (!fs.existsSync(parentPath) || !fs.statSync(parentPath).isDirectory()) {
      continue;
    }

    for (const entry of fs.readdirSync(parentPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const candidate = normalizePath(path.join(parentPath, entry.name));
      if (isDashboard(candidate)) {
        const dashboard = readDashboard(candidate);
        found.set(dashboard.path, dashboard);
      }
    }
  }
  return [...found.values()];
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readManifest(packagePath: string): Record<string, unknown> {
  return parseManifest(fs.readFileSync(packagePath, "utf8"));
}

function parseManifest(packageContents: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(packageContents);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("package.json must contain a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`invalid-package:${error instanceof Error ? error.message : String(error)}`);
  }
}

function readManifestOrEmpty(folder: string): Record<string, unknown> {
  try {
    return readManifest(path.join(normalizePath(folder), "package.json"));
  } catch {
    return {};
  }
}

function isInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** True when `filePath` is a file whose real location (after symlinks) is still inside `parent`. */
function isExistingFileInside(filePath: string, parent: string, dashboardPath: string): boolean {
  try {
    if (!isRequiredPath(filePath, dashboardPath, (stats) => stats.isFile())) {
      return false;
    }
  } catch (error) {
    // A path segment that is a file (e.g. "index.html/x") means the entry does not exist.
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
  return isInside(fs.realpathSync(filePath), fs.realpathSync(parent));
}

async function isExistingFileInsideAsync(
  filePath: string,
  parent: string,
  dashboardPath: string
): Promise<boolean> {
  try {
    if (!await isRequiredPathAsync(filePath, dashboardPath, (stats) => stats.isFile())) {
      return false;
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
  const [realFile, realParent] = await Promise.all([fs.promises.realpath(filePath), fs.promises.realpath(parent)]);
  return isInside(realFile, realParent);
}

async function isRequiredPathAsync(
  requiredPath: string,
  dashboardPath: string,
  matches: (stats: fs.Stats) => boolean
): Promise<boolean> {
  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(requiredPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      // Distinguish "file missing" (invalid) from "whole dashboard gone" (unavailable).
      await fs.promises.stat(dashboardPath);
      return false;
    }
    throw error;
  }
  return matches(stats);
}

function toDashboardInfo(dashboardPath: string, manifest: Record<string, unknown>): DashboardInfo {
  const fallbackName = typeof manifest.name === "string" ? manifest.name : path.basename(dashboardPath);
  return {
    path: dashboardPath,
    displayName: stringField(manifest.displayName) ?? stringField(manifest.title) ?? fallbackName,
    description: stringField(manifest.description) ?? ""
  };
}

function isRequiredPath(
  requiredPath: string,
  dashboardPath: string,
  matches: (stats: fs.Stats) => boolean
): boolean {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(requiredPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      fs.statSync(dashboardPath);
      return false;
    }
    throw error;
  }
  return matches(stats);
}
