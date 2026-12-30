import { defineWebSocketHandler } from 'h3';
import type { Peer, WSError } from 'crossws';
import type { Role, SessionRef } from '../../../../src/lib/auth/types';
import { isTlsUrl, MISSING_PIN_CLOSE_REASON, openAgentWebSocket } from '../../../../src/lib/clients/agent-http';

declare module 'crossws' {
  interface PeerContext {
    /** Null when sign-in is turned off. */
    session?: SessionRef | null;
  }
}

const TERMINAL_ROLES: Role[] = ['admin', 'operator'];
const ROLE_CHANGED_CLOSE_REASON = 'Your role was changed and no longer allows terminal use. Ask an admin if you need it.';

interface OpenTerminal {
  /** Null while the host and its keys are looked up. A socket in this field may not be open yet. */
  agentWs: WebSocket | null;
  stopSessionWatch: () => void;
}

const terminals = new Map<string, OpenTerminal>();

/** Closes the connection to the agent, but not the browser's WebSocket, which every caller must close itself if it is still open. The shell in the container keeps running on purpose, also after an admin revoked the user's sign-in session, so that a closed terminal never stops a running command. */
function endTerminal(peer: Peer, code: number): void {
  const terminal = terminals.get(peer.id);
  if (!terminal) return;
  terminals.delete(peer.id);
  terminal.stopSessionWatch();
  try { terminal.agentWs?.close(code); } catch { /* already closed */ }
}

// xterm default geometry; used as fallback when the client supplies missing/invalid cols/rows.
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
// Matches the agent's clamp at agent/src/routes/exec.ts so the proxy can never
// forward a value the agent would reject.
const MIN_DIM = 1;
const MAX_DIM = 500;

function clampDim(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < MIN_DIM) return MIN_DIM;
  if (i > MAX_DIM) return MAX_DIM;
  return i;
}

export default defineWebSocketHandler({
  // Auth must complete before open()'s host lookup: an unauthenticated caller
  // must get an identical rejection no matter which host name it supplies.
  async upgrade(request) {
    const url = new URL(request.url);
    if (!url.searchParams.get('host')) {
      throw Response.json({ error: 'Missing host parameter' }, { status: 400 });
    }

    const { authenticateWsUpgrade } = await import('../../../../src/lib/auth/ws-auth');
    const auth = await authenticateWsUpgrade(request);
    if (!auth) {
      throw Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { requireRole, ForbiddenError } = await import('../../../../src/lib/auth/require-role');
    try {
      requireRole(...TERMINAL_ROLES)(auth.user);
    } catch (err) {
      if (!(err instanceof ForbiddenError)) throw err;
      throw Response.json({ error: 'Insufficient permissions' }, { status: 403 });
    }
    return { context: { session: auth.session } };
  },

  async open(peer: Peer) {
    // Messages arriving before the agent connection is open are dropped by the
    // message handler's readyState check. The async window here is the DB lookup +
    // JWT sign + agent WS handshake; client input before that is discarded.
    const url = new URL(peer.request.url);
    const pathParts = url.pathname.split('/').filter(Boolean);
    const containerId = pathParts.at(-1)!;
    const host = url.searchParams.get('host')!;
    const shell = url.searchParams.get('shell') ?? 'auto';
    // Defense-in-depth: clamp to integers in [1, 500] before interpolating into the
    // agent URL. Without this, a client could inject extra query params via
    // ?cols=80%26evil=x even though the agent regex-validates containerId and
    // ignores unknown params today.
    const cols = clampDim(url.searchParams.get('cols'), DEFAULT_COLS);
    const rows = clampDim(url.searchParams.get('rows'), DEFAULT_ROWS);

    const terminal: OpenTerminal = { agentWs: null, stopSessionWatch: () => undefined };
    terminals.set(peer.id, terminal);

    try {
      // Dynamic imports required: static imports break the client bundle with node:async_hooks errors.
      const { sessionWatch } = await import('../../../../src/lib/auth/session-watch');
      if (terminals.get(peer.id) !== terminal) return;
      const { session } = peer.context;
      if (session) {
        terminal.stopSessionWatch = sessionWatch.watch(session, TERMINAL_ROLES, (cause) => {
          endTerminal(peer, 1000);
          // useContainerTerminal shows "Session ended" and a Reconnect button for codes 1000 and 1001. For every other code it shows the reason, without a button.
          try {
            if (cause === 'role-changed') peer.close(1008, ROLE_CHANGED_CLOSE_REASON);
            else peer.close(1000, 'Session ended');
          } catch { /* already closed */ }
        });
      }
      const { databaseConnectionManager } = await import('../../../../src/lib/clients/database-client');
      const { loadDatabaseConfig } = await import('../../../../src/lib/config/database-config');
      const { HostRepository } = await import('../../../../src/lib/database/repositories/host-repository');
      const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
      const hostRepo = new HostRepository(dbClient.getPool());
      const managedHost = await hostRepo.findByName(host);

      if (!managedHost) {
        endTerminal(peer, 1011);
        peer.close(1011, 'Unknown host');
        return;
      }

      const { AgentKeypairsRepository } = await import('../../../../src/lib/database/repositories/agent-keypairs-repository');
      const { AgentTlsCertificatesRepository } = await import(
        '../../../../src/lib/database/repositories/agent-tls-certificates-repository'
      );
      const { loadMasterKeyring } = await import('../../../../src/lib/crypto/master-key');
      const { signAgentJwt } = await import('../../../../src/lib/crypto/agent-jwt');
      const keyring = await loadMasterKeyring();
      const keypairs = new AgentKeypairsRepository(dbClient.getPool(), keyring);
      const privateKey = await keypairs.getPrivateKeyForHost(host);

      if (!privateKey) {
        endTerminal(peer, 1011);
        peer.close(1011, 'No agent keypair for host');
        return;
      }

      const jwt = await signAgentJwt(privateKey, host);

      // Convert http/https to ws/wss for the agent WebSocket URL.
      const agentBase = managedHost.agentUrl.replace(/^https?/, (m) => m === 'https' ? 'wss' : 'ws');
      const agentUrl = `${agentBase}/exec/${encodeURIComponent(containerId)}?shell=${encodeURIComponent(shell)}&cols=${cols}&rows=${rows}`;

      // A missing pin is permanent, so close with an actionable reason instead of a generic 1011.
      const tlsCerts = new AgentTlsCertificatesRepository(dbClient.getPool());
      const caCertPem = (await tlsCerts.getCertForHost(host))?.trim() || null;
      if (isTlsUrl(agentBase) && !caCertPem) {
        // The close reason is capped at 123 bytes, so it carries the recovery hint rather than the
        // host name the terminal pane and server log already show.
        console.error('[docker-exec-ws] no pinned TLS certificate for host:', host);
        endTerminal(peer, 1011);
        try { peer.close(1011, MISSING_PIN_CLOSE_REASON); } catch { /* not open yet */ }
        return;
      }

      // If the browser closed the terminal or the session ended during the lookups above, endTerminal() has already run, so a connection made now would stay open.
      if (terminals.get(peer.id) !== terminal) return;

      // openAgentWebSocket is the sanctioned agent-socket seam: it pins the host's
      // TLS certificate for wss agent URLs (a raw WebSocket here fails the TLS
      // handshake on self-signed agents) and accepts the header object Bun needs.
      const agentWs = openAgentWebSocket(
        agentUrl,
        {
          headers: { Authorization: `Bearer ${jwt}` },
        },
        { caCertPem },
      );

      terminal.agentWs = agentWs;
      agentWs.binaryType = 'arraybuffer';

      agentWs.onmessage = (event) => {
        try {
          // crossws peer.send expects BufferSource for binary; Uint8Array is more
          // portable than Buffer across adapters (some stringify Buffer via .toString()).
          peer.send(event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : event.data);
        } catch (err) {
          // Peer is gone but the agent stream is still running with nowhere to
          // deliver to. Close it (1001 going-away) so the upstream exec session
          // stops producing output and the agent can free resources.
          console.error('[docker-exec-ws] peer.send failed, closing agent ws:', err instanceof Error ? err.message : String(err), { host, containerId });
          try { agentWs.close(1001); } catch { /* already closed */ }
        }
      };

      agentWs.onclose = (event) => {
        endTerminal(peer, 1000);
        try { peer.close(event.code || 1000, event.reason || ''); } catch { /* already closed */ }
      };

      agentWs.onerror = (ev: Event) => {
        // endTerminal() may have closed this WebSocket while it was still connecting. That also fires an error event, but it is no agent failure to report.
        if (terminals.get(peer.id) !== terminal) return;
        // Without this log the operator sees nothing for upstream failures
        // (DNS, connection refused, expired JWT, TLS handshake, agent crash);
        // the browser only sees a generic 1011 close.
        const detail = (ev as ErrorEvent).error;
        console.error('[docker-exec-ws] agent ws error:', {
          host,
          containerId,
          error: detail instanceof Error ? detail.message : String(detail ?? 'unknown'),
        });
        endTerminal(peer, 1011);
        try { peer.close(1011, 'Agent connection error'); } catch { /* already closed */ }
      };
    } catch (err) {
      endTerminal(peer, 1011);
      console.error('[docker-exec-ws] open error:', err instanceof Error ? err.message : String(err));
      try { peer.close(1011, 'Internal error'); } catch { /* already closed */ }
    }
  },

  message(peer: Peer, message) {
    const agentWs = terminals.get(peer.id)?.agentWs;
    if (!agentWs || agentWs.readyState !== WebSocket.OPEN) return;
    // rawData may be ArrayBuffer, Buffer, or null depending on binaryType and crossws adapter.
    const raw = (message as { rawData?: ArrayBuffer | Buffer | null }).rawData ?? message.text();
    if (raw instanceof ArrayBuffer) {
      agentWs.send(raw);
    } else if (Buffer.isBuffer(raw)) {
      // WebSocket.send() expects BufferSource; convert Buffer (which has ArrayBufferLike) to Uint8Array.
      agentWs.send(new Uint8Array(raw));
    } else {
      agentWs.send(raw);
    }
  },

  close(peer: Peer) {
    endTerminal(peer, 1000);
  },

  error(peer: Peer, err?: WSError) {
    console.error('[docker-exec-ws] peer error:', { peerId: peer.id, error: err?.message ?? '(no error)' });
    endTerminal(peer, 1011);
  },
});
