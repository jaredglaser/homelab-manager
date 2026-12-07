import type { SettingsWireMessage } from '@/types/settings';
import { listenWithReconnect, type ListenerConnection, type PgListener } from '@/lib/database/pg-listener';
import { connectServerListener, getServerPool } from '@/lib/database/snapshot-broadcaster';
import { HeldSubscribers, type HeldSubscriber } from '@/lib/database/held-subscribers';
import { USER_SETTINGS_CHANNEL, parseUserSettingsNotifyPayload } from '@/lib/database/repositories/settings-repository';

type SettingsCallback = (message: SettingsWireMessage) => void;

const GLOBAL_SETTINGS_CHANNEL = 'settings_change';

async function defaultLoadAllSettings(): Promise<Map<string, string>> {
  const { SettingsRepository } = await import('@/lib/database/repositories/settings-repository');
  return await new SettingsRepository(await getServerPool()).getAll();
}

async function defaultLoadSingleSetting(key: string): Promise<string | null> {
  const { SettingsRepository } = await import('@/lib/database/repositories/settings-repository');
  return await new SettingsRepository(await getServerPool()).get(key);
}

export interface SettingsBroadcastServiceDeps<Scope = void> {
  connect?: () => Promise<ListenerConnection>;
  channel?: string;
  /** Maps a NOTIFY payload to the scope whose subscribers receive the change. A null result drops it. */
  parseNotification?: (payload: string) => { scope: Scope; key: string } | null;
  loadAllSettings?: (scope: Scope) => Promise<Map<string, string>>;
  loadSingleSetting?: (key: string, scope: Scope) => Promise<string | null>;
}

/**
 * Server-side broadcast service for settings changes.
 *
 * Listens to PostgreSQL NOTIFY on one channel and broadcasts changes to the subscribers of the scope the
 * notification names. A subscriber gets its scope's full settings as an 'init' message when it subscribes and
 * again after each (re)LISTEN, so a change made while the database connection was down still arrives.
 *
 * Auto-starts on first subscriber, auto-stops on last unsubscribe.
 */
export class SettingsBroadcastService<Scope = void> {
  private readonly subscribers: HeldSubscribers<SettingsWireMessage, Scope>;
  private listening: AbortController | null = null;
  private listener: PgListener | null = null;
  private listened = false;
  private readonly connect: () => Promise<ListenerConnection>;
  private readonly channel: string;
  private readonly parseNotification: (payload: string) => { scope: Scope; key: string } | null;
  private readonly loadAllSettings: (scope: Scope) => Promise<Map<string, string>>;
  private readonly loadSingleSetting: (key: string, scope: Scope) => Promise<string | null>;

  constructor(deps: SettingsBroadcastServiceDeps<Scope> = {}) {
    this.connect = deps.connect ?? connectServerListener;
    this.channel = deps.channel ?? GLOBAL_SETTINGS_CHANNEL;
    this.subscribers = new HeldSubscribers(this.name());
    this.parseNotification = deps.parseNotification ?? ((key) => ({ scope: undefined as Scope, key }));
    this.loadAllSettings = deps.loadAllSettings ?? defaultLoadAllSettings;
    this.loadSingleSetting = deps.loadSingleSetting ?? defaultLoadSingleSetting;
  }

  subscribe(callback: SettingsCallback, scope: Scope): () => void {
    const subscriber = this.subscribers.add(callback, scope);
    if (this.listening === null) this.startListening();
    else if (this.listened) {
      this.sendInit(scope, [subscriber]).catch((err: unknown) => {
        console.debug(`[${this.name()}] Failed to load the settings for a new subscriber, resyncing:`, err);
        this.listener?.requestResync();
      });
    }

    return () => {
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0) this.stopListening();
    };
  }

  stop(): Promise<void> {
    this.stopListening();
    this.subscribers.clear();
    return Promise.resolve();
  }

  private startListening(): void {
    const controller = new AbortController();
    this.listening = controller;
    this.listened = false;
    this.listener = listenWithReconnect({
      name: this.name(),
      channels: [this.channel],
      connect: this.connect,
      onNotification: (_channel, payload) => {
        if (payload) void this.handleChange(payload);
      },
      onListening: async () => {
        if (this.listening !== controller) return;
        this.listened = true;
        await this.resyncAllSubscribers();
      },
      signal: controller.signal,
    });
  }

  private stopListening(): void {
    this.listening?.abort();
    this.listening = null;
    this.listener = null;
    this.listened = false;
  }

  private name(): string {
    return `SettingsBroadcastService ${this.channel}`;
  }

  private sendInit(scope: Scope, targets: HeldSubscriber<SettingsWireMessage, Scope>[]): Promise<void> {
    return this.subscribers.sendState(targets, async () => ({
      type: 'init',
      settings: Object.fromEntries(await this.loadAllSettings(scope)),
    }));
  }

  private async resyncAllSubscribers(): Promise<void> {
    const byScope = new Map<Scope, HeldSubscriber<SettingsWireMessage, Scope>[]>();
    for (const subscriber of this.subscribers.all()) {
      const group = byScope.get(subscriber.meta);
      if (group) group.push(subscriber);
      else byScope.set(subscriber.meta, [subscriber]);
    }
    const loads = await Promise.allSettled([...byScope].map(([scope, targets]) => this.sendInit(scope, targets)));
    const failed = loads.find((load): load is PromiseRejectedResult => load.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async handleChange(payload: string): Promise<void> {
    const target = this.parseNotification(payload);
    if (target === null || !this.subscribers.some((subscriber) => subscriber.meta === target.scope)) return;
    try {
      const value = await this.loadSingleSetting(target.key, target.scope);
      if (value !== null) {
        this.subscribers.send({ type: 'change', key: target.key, value }, (subscriber) => subscriber.meta === target.scope);
      }
    } catch (error) {
      console.error('[SettingsBroadcastService] Failed to handle change:', error);
    }
  }
}

export const settingsBroadcastService = new SettingsBroadcastService();

/** Scoped by user id, which the caller takes from the authenticated session. */
export const userSettingsBroadcastService = new SettingsBroadcastService<number>({
  channel: USER_SETTINGS_CHANNEL,
  parseNotification: parseUserSettingsNotifyPayload,
  loadAllSettings: async (userId) => {
    const { UserSettingsRepository } = await import('@/lib/database/repositories/settings-repository');
    return await new UserSettingsRepository(await getServerPool()).getAll(userId);
  },
  loadSingleSetting: async (key, userId) => {
    const { UserSettingsRepository } = await import('@/lib/database/repositories/settings-repository');
    return await new UserSettingsRepository(await getServerPool()).get(userId, key);
  },
});
