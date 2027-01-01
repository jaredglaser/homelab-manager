import type { CancelBlock, ComposeCancelFrame } from '../types/protocol';

/** Knows whether a run can be stopped at this moment without harm, and stops it. */
export class RunCancel {
  private readonly controller = new AbortController();
  private state: ComposeCancelFrame['state'] | undefined;

  constructor(private readonly onChange: (state: ComposeCancelFrame['state']) => void = () => undefined) {}

  /** Aborts once a cancel was accepted. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get requested(): boolean {
    return this.signal.aborted;
  }

  setState(state: ComposeCancelFrame['state']): void {
    if (this.requested || state === this.state) return;
    this.state = state;
    this.onChange(state);
  }

  /** Stops the run, or returns why it can't be stopped at this moment. */
  request(): 'cancelling' | CancelBlock {
    if (this.state !== 'possible') return this.state ?? 'starting';
    this.controller.abort();
    return 'cancelling';
  }
}
