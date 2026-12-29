// One home for mux wire timing: the keepalive ping cadence and the reconnect
// backoff shared by the browser socket and the server agent-pipe retry.

export const PING_INTERVAL_MS = 10_000;
/** Two missed pings. It must stay under STALE_THRESHOLD_MS, or a server that vanished is blamed on the hosts first. */
export const SILENCE_LIMIT_MS = 25_000;
/** Close code of a connection without a valid session. */
export const WS_CLOSE_UNAUTHORIZED = 1008;
export const RECONNECT_BASE_BACKOFF_MS = 1_000;
export const RECONNECT_MAX_BACKOFF_MS = 16_000;
