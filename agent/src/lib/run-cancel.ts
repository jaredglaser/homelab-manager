/** Says whether a run can be stopped at this moment without leaving a container off, and stops it. */
export class RunCancel {
  private readonly controller = new AbortController();
  private possible = false;

  constructor(private readonly onChange: (possible: boolean) => void = () => undefined) {}

  /** Aborts once a cancel was accepted. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get requested(): boolean {
    return this.signal.aborted;
  }

  setPossible(possible: boolean): void {
    if (this.requested || possible === this.possible) return;
    this.possible = possible;
    this.onChange(possible);
  }

  /** Returns false when the run can't be stopped at this moment. */
  request(): boolean {
    if (this.possible) this.controller.abort();
    return this.requested;
  }
}
