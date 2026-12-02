/**
 * One continuous progress indicator for a view, shared by several background tasks.
 *
 * The indicator starts with the first task and stops only when no task has been running for
 * `graceMs`, so tasks that follow each other (loading the list, then checking the local copies)
 * show a single uninterrupted loader instead of a flickering one.
 */
export class ViewProgress {
  private active = 0;
  private finish: (() => void) | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * @param show Shows the indicator until the given promise settles, e.g. VS Code's
   *   `window.withProgress({ location: { viewId } }, () => done)`.
   */
  constructor(
    private readonly show: (done: Promise<void>) => void,
    private readonly graceMs = 150
  ) {}

  /** Keeps the indicator active until `work` settles, and returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    this.begin();
    const end = (): void => this.end();
    work.then(end, end);
    return work;
  }

  /** Runs `task` with the indicator active. */
  run<T>(task: () => Promise<T>): Promise<T> {
    let work: Promise<T>;
    try {
      work = task();
    } catch (error) {
      work = Promise.reject(error);
    }
    return this.track(work);
  }

  get isActive(): boolean {
    return this.finish !== undefined;
  }

  dispose(): void {
    this.clearIdleTimer();
    this.finish?.();
    this.finish = undefined;
  }

  private begin(): void {
    this.active++;
    this.clearIdleTimer();
    if (!this.finish) {
      const done = new Promise<void>((resolve) => { this.finish = resolve; });
      this.show(done);
    }
  }

  private end(): void {
    this.active--;
    if (this.active > 0) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active === 0) {
        this.finish?.();
        this.finish = undefined;
      }
    }, this.graceMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
}
