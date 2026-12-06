export interface HeldSubscriber<E, Meta> {
  readonly callback: (event: E) => void;
  readonly meta: Meta;
  /** Sequence of the newest state load this subscriber waits for, or null when it is not waiting. */
  awaiting: number | null;
  held: E[];
}

/**
 * Subscribers of a payload-driven broadcast. A subscriber waiting for its state is sent the changes that
 * arrive meanwhile only after that state, since a load that read the database before a change commits
 * would otherwise overwrite the change.
 */
export class HeldSubscribers<E, Meta = void> {
  private readonly subscribers = new Map<(event: E) => void, HeldSubscriber<E, Meta>>();
  private loadSeq = 0;

  constructor(private readonly name: string) {}

  get size(): number {
    return this.subscribers.size;
  }

  add(callback: (event: E) => void, meta: Meta): HeldSubscriber<E, Meta> {
    const subscriber: HeldSubscriber<E, Meta> = { callback, meta, awaiting: null, held: [] };
    this.subscribers.set(callback, subscriber);
    return subscriber;
  }

  delete(subscriber: HeldSubscriber<E, Meta>): void {
    if (this.subscribers.get(subscriber.callback) === subscriber) this.subscribers.delete(subscriber.callback);
  }

  clear(): void {
    this.subscribers.clear();
  }

  all(): HeldSubscriber<E, Meta>[] {
    return [...this.subscribers.values()];
  }

  some(predicate: (subscriber: HeldSubscriber<E, Meta>) => boolean): boolean {
    return this.all().some(predicate);
  }

  send(event: E, to: (subscriber: HeldSubscriber<E, Meta>) => boolean = () => true): void {
    for (const subscriber of this.all()) {
      if (!to(subscriber)) continue;
      if (subscriber.awaiting === null) this.call(subscriber, event);
      else subscriber.held.push(event);
    }
  }

  /**
   * Sends each target the loaded state, then what was held for it. A target that asked for a newer load
   * meanwhile waits for that one. A failed load releases the held changes without a state, then rejects.
   */
  async sendState(targets: Iterable<HeldSubscriber<E, Meta>>, load: () => Promise<E>): Promise<void> {
    const seq = ++this.loadSeq;
    const waiting = [...targets];
    for (const subscriber of waiting) subscriber.awaiting = seq;
    let state: { event: E } | { error: unknown };
    try {
      state = { event: await load() };
    } catch (error) {
      state = { error };
    }
    for (const subscriber of waiting) {
      if (subscriber.awaiting !== seq || this.subscribers.get(subscriber.callback) !== subscriber) continue;
      subscriber.awaiting = null;
      if ('event' in state) this.call(subscriber, state.event);
      for (const event of subscriber.held.splice(0)) this.call(subscriber, event);
    }
    if ('error' in state) throw state.error;
  }

  private call(subscriber: HeldSubscriber<E, Meta>, event: E): void {
    try {
      subscriber.callback(event);
    } catch (err) {
      console.error(`[${this.name}] Subscriber callback failed:`, err);
    }
  }
}
