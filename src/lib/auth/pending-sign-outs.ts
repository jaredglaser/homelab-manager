import { getServerPool } from '@/lib/database/snapshot-broadcaster';
import { backoffDelayMs } from '@/lib/utils/backoff';

const RETRY_DELAY = { baseMs: 1_000, capMs: 5_000 };

export interface PendingSignOutsDeps {
  deleteSessions: (sessionIds: string[]) => Promise<void>;
}

/**
 * Deletes sessions whose deletion failed at sign-out, for example because the database was restarting. It tries until
 * it succeeds. The user cannot sign out a second time, because the first sign-out already removed their cookie. The
 * list is only in memory: if the web server restarts first, the session stays in the database until its end time.
 */
export class PendingSignOuts {
  private readonly sessionIds = new Set<string>();
  private running = false;

  constructor(private readonly deps: PendingSignOutsDeps) {}

  add(sessionId: string): void {
    this.sessionIds.add(sessionId);
    if (!this.running) void this.run();
  }

  private async run(): Promise<void> {
    this.running = true;
    let lastError = '';
    for (let attempt = 0; this.sessionIds.size > 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, backoffDelayMs(attempt, RETRY_DELAY)));
      const sessionIds = [...this.sessionIds];
      try {
        await this.deps.deleteSessions(sessionIds);
      } catch (err) {
        // Logs an error only when it is a new one, because this can repeat every 5 seconds.
        if (String(err) !== lastError) console.error('[PendingSignOuts] Could not delete the sessions, trying again:', err);
        lastError = String(err);
        continue;
      }
      for (const sessionId of sessionIds) this.sessionIds.delete(sessionId);
      console.info(`[PendingSignOuts] Deleted ${sessionIds.length} session(s) whose deletion had failed at sign-out`);
    }
    this.running = false;
  }
}

export const pendingSignOuts = new PendingSignOuts({
  deleteSessions: async (sessionIds) => {
    const { SessionRepository } = await import('@/lib/database/repositories/session-repository');
    await new SessionRepository(await getServerPool()).deleteByIds(sessionIds);
  },
});
