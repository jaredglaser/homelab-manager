/** Words for the states zpool prints, from the worst to the best. */
const STATES = [
  { raw: 'SUSPENDED', label: 'Suspended', tone: 'error' },
  { raw: 'FAULTED', label: 'Faulted', tone: 'error' },
  { raw: 'UNAVAIL', label: 'Unavailable', tone: 'error' },
  { raw: 'REMOVED', label: 'Removed', tone: 'warning' },
  { raw: 'OFFLINE', label: 'Offline', tone: 'warning' },
  { raw: 'DEGRADED', label: 'Degraded', tone: 'warning' },
  { raw: 'ONLINE', label: 'Online', tone: 'ok' },
] as const;

export type ZfsDeviceState = (typeof STATES)[number];

/** Null for a device without a state, and for a spare, which reports AVAIL or INUSE. */
export function zfsDeviceState(raw: string | null): ZfsDeviceState | null {
  return STATES.find((state) => state.raw === raw) ?? null;
}

export function worstZfsState(states: Iterable<ZfsDeviceState | null>): ZfsDeviceState | null {
  const present = new Set(states);
  return STATES.find((state) => present.has(state)) ?? null;
}

export function compareZfsStates(a: ZfsDeviceState, b: ZfsDeviceState): number {
  return STATES.indexOf(a) - STATES.indexOf(b);
}

export function poolProblemMessage(pool: string, host: string, state: ZfsDeviceState): string | null {
  if (state.raw === 'ONLINE') return null;
  if (state.raw === 'DEGRADED') {
    return `${pool} on ${host} is degraded. A device has failed or is missing, so the pool has lost redundancy. Your data is still readable.`;
  }
  return `${pool} on ${host} is ${state.label.toLowerCase()}. Data on this pool may be unavailable.`;
}
