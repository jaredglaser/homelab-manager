import { useCallback, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { listAgentsInventory, rotateHostTls, updateAgent } from '@/data/hosts/functions'
import type { AgentInventoryEntry, RotateHostTlsResult, UpdateAgentResult } from '@/data/hosts/functions'
import type { AgentRowFeedback, AgentUpdateResult, HostRunRefusalCode, TlsEnrollmentStatus } from '@/lib/hosts/agent-inventory'
import { ENROLLMENT_START_FAILED_MESSAGE, enrollmentRowFeedback, hostRunRefusalMessage, type EndedTlsEnrollment } from '@/lib/hosts/enrollment-feedback'
import { updateFailureMessage } from '@/lib/errors/agent-route-failure-copy'
import { DASHBOARD_UNREACHABLE_MESSAGE, serverFnErrorMessage } from '@/lib/errors/server-fn-error-copy'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'
import { useMuxChannel } from '@/lib/mux/use-mux-channel'
import { agentInventoryChannel } from '@/lib/channels/agent-inventory'
import { useToast } from '@/hooks/toastAtom'
import { useZfsNodes } from '@/hooks/useZfsNodes'
import type { ZfsNodeSummary } from '@/lib/zfs/node-state'

export const AGENTS_INVENTORY_QUERY_KEY = ['agents-inventory'] as const

export const AGENT_UPDATE_RUNNING_MESSAGE = 'Updating the agent. This takes up to a minute.'

export const AGENT_UPDATE_INTERRUPTED_MESSAGE =
  "The dashboard restarted during this update, so its result was not recorded. Check the agent's version here, and update again if it did not change."

export const AGENT_UPDATE_ERRORED_MESSAGE =
  "The update stopped with an error before its result was known. Check the agent's version here, and update again if it did not change."

function isRunRefusal(value: object): value is { code: HostRunRefusalCode } {
  return 'code' in value && (value.code === 'update_already_running' || value.code === 'enrollment_already_running')
}

function isUpdateResult(value: unknown): value is UpdateAgentResult {
  if (typeof value !== 'object' || value === null || !('healthy' in value)) return false
  if (!('at' in value) || typeof value.at !== 'string') return false
  if (value.healthy === true) return 'outcome' in value && value.outcome === 'started'
  return value.healthy === false && isRunRefusal(value)
}

function describeUpdateResult(result: AgentUpdateResult): AgentRowFeedback {
  if (result.healthy && result.outcome === 'already_current') {
    return { severity: 'info', message: 'Already up to date. The agent runs the latest image, so nothing was changed.' }
  }
  if (result.healthy && result.version) {
    return { severity: 'success', message: `Update confirmed, agent now on v${result.version}` }
  }
  if (result.healthy) {
    return { severity: 'success', message: 'Update confirmed, agent restarted on the new image' }
  }
  return {
    severity: 'error',
    message: updateFailureMessage(result.code, result.message),
  }
}

const UPDATE_CALL_FAILED_MESSAGE = "Couldn't start the update. Reload the page and try again."

/** `at` is server time only: a browser clock would misorder it against the row's update. */
type TimedFeedback = AgentRowFeedback & { at: string }

/** A finished update only shows when it ended after this tab first saw the row, so a reload shows the row as usual. */
function rowUpdateFeedback(agent: AgentInventoryEntry, baselineAt: string | null): TimedFeedback | null {
  const update = agent.update
  if (!update) return null
  if (update.state === 'running') return { severity: 'info', message: AGENT_UPDATE_RUNNING_MESSAGE, at: update.at }
  if (update.at === baselineAt) return null
  if (update.state === 'interrupted') return { severity: 'error', message: AGENT_UPDATE_INTERRUPTED_MESSAGE, at: update.at }
  if (update.state === 'errored') return { severity: 'error', message: AGENT_UPDATE_ERRORED_MESSAGE, at: update.at }
  return { ...describeUpdateResult(update.result), at: update.at }
}

/** The toast an update owes the tab that started it, once it has ended after `startedAt`. Undefined while it has not ended. */
function endedUpdateToast(entry: AgentInventoryEntry | undefined, startedAt: string): string | null | undefined {
  const update = entry?.update
  if (!update || update.state === 'running' || update.at <= startedAt) return undefined
  if (update.state === 'errored') return AGENT_UPDATE_ERRORED_MESSAGE
  if (update.state === 'done' && !update.result.healthy) return describeUpdateResult(update.result).message
  return null
}

function isEnrollmentStart(value: unknown): value is RotateHostTlsResult {
  if (typeof value !== 'object' || value === null || !('started' in value)) return false
  if (!('at' in value) || typeof value.at !== 'string') return false
  if (value.started === true) return true
  return value.started === false && isRunRefusal(value)
}

/** The host cannot work until someone acts on this result: an unverified host whose verification did not succeed, or an agent waiting for the plain HTTP confirmation. */
function stillNeedsAction(agent: AgentInventoryEntry, enrollment: TlsEnrollmentStatus): boolean {
  if (enrollment.state === 'running') return false
  if (enrollment.state !== 'done') return agent.pending
  if (enrollment.result.ok) return false
  return agent.pending || enrollment.result.code === 'plaintext_confirmation_required'
}

/** A finished enrollment only shows when it ended after this tab first saw the row, so a reload shows the row as usual. A result the host still needs action on shows in every tab until the next run. */
function rowEnrollmentFeedback(agent: AgentInventoryEntry, baselineAt: string | null): TimedFeedback | null {
  const enrollment = agent.enrollment
  if (!enrollment) return null
  if (enrollment.state !== 'running' && enrollment.at === baselineAt && !stillNeedsAction(agent, enrollment)) return null
  return { ...enrollmentRowFeedback(enrollment, agent), at: enrollment.at }
}

function endedEnrollment(entry: AgentInventoryEntry, startedAt: string): EndedTlsEnrollment | undefined {
  const enrollment = entry.enrollment
  if (!enrollment || enrollment.state === 'running' || enrollment.at <= startedAt) return undefined
  return enrollment
}

function hasEndedUpdate(entry: AgentInventoryEntry, after: string): boolean {
  return entry.update !== null && entry.update.state !== 'running' && entry.update.at > after
}

function newest(...candidates: (TimedFeedback | null | undefined)[]): TimedFeedback | undefined {
  let shown: TimedFeedback | undefined
  for (const candidate of candidates) {
    if (candidate && (!shown || candidate.at >= shown.at)) shown = candidate
  }
  return shown
}

export interface EnrollmentOptions {
  /** Re-points the host: the run enrolls at this address and stores it only when it succeeds. */
  agentUrl?: string
  acceptPlaintextEnrollment?: boolean
}

/** `ended` settles from the live host list with the end of the run that holds the host, null when that is an agent update. It never settles for a host removed mid-run. */
export type EnrollmentStart =
  | { started: true; ended: Promise<EndedTlsEnrollment> }
  | { started: false; refusal: string; ended: Promise<EndedTlsEnrollment | null> }

type RunKey = 'update' | 'enrollment'

function withRunning(entries: AgentInventoryEntry[] | undefined, key: RunKey, hostId: number, at: string) {
  const running = { state: 'running', at } as const satisfies NonNullable<AgentInventoryEntry[RunKey]>
  return entries?.map((entry) => {
    const run = entry[key]
    return entry.id === hostId && (run === null || run.at < at) ? { ...entry, [key]: running } : entry
  })
}

function baselineFor(baselines: Partial<Record<number, string | null>>, entry: AgentInventoryEntry, key: RunKey): string | null {
  return entry.id in baselines ? (baselines[entry.id] ?? null) : (entry[key]?.at ?? null)
}

function without<V>(byHost: Partial<Record<number, V>>, hostId: number): Partial<Record<number, V>> {
  const rest = { ...byHost }
  delete rest[hostId]
  return rest
}

function withUnseenBaselines(prev: Partial<Record<number, string | null>>, entries: AgentInventoryEntry[], key: RunKey) {
  const unseen = entries.filter((entry) => !(entry.id in prev))
  return unseen.length === 0 ? prev : { ...prev, ...Object.fromEntries(unseen.map((entry) => [entry.id, entry[key]?.at ?? null])) }
}

/** A start failure is stamped with the row's newest run. It still shows on a tie only because it is the last argument to newest(). */
function latestRunAt(entry: AgentInventoryEntry | undefined): string {
  const update = entry?.update?.at ?? ''
  const enrollment = entry?.enrollment?.at ?? ''
  return update > enrollment ? update : enrollment
}

export interface AgentInventoryState {
  agents: AgentInventoryEntry[]
  isLoading: boolean
  isError: boolean
  updatingHostIds: ReadonlySet<number>
  enrollingHostIds: ReadonlySet<number>
  feedbackByHost: Record<number, AgentRowFeedback>
  /** null until the ZFS node list has loaded, so no agent is told to add a node it may already have. */
  zfsNodes: ZfsNodeSummary[] | null
  onUpdate: (hostId: number) => void
  /** Rejects when the run could not be started. Its progress and result show on the host's row either way. */
  onEnroll: (hostId: number, options?: EnrollmentOptions) => Promise<EnrollmentStart>
  onRetry: () => void
}

export function useAgentInventory(): AgentInventoryState {
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const [pendingByHost, setPendingByHost] = useState<Partial<Record<number, true>>>({})
  const [localByHost, setLocalByHost] = useState<Partial<Record<number, TimedFeedback>>>({})
  const [baselineByHost, setBaselineByHost] = useState<Partial<Record<number, string | null>>>({})
  const startedHereRef = useRef<Partial<Record<number, string>>>({})
  const [startingEnrollmentByHost, setStartingEnrollmentByHost] = useState<Partial<Record<number, true>>>({})
  const [enrollmentBaselineByHost, setEnrollmentBaselineByHost] = useState<Partial<Record<number, string | null>>>({})
  const runWaitersRef = useRef(new Set<(entries: AgentInventoryEntry[]) => boolean>())

  const recordBaseline = useCallback((entries: AgentInventoryEntry[]) => {
    setBaselineByHost((prev) => withUnseenBaselines(prev, entries, 'update'))
    setEnrollmentBaselineByHost((prev) => withUnseenBaselines(prev, entries, 'enrollment'))
  }, [])

  const settleRunWaiters = useCallback((entries: AgentInventoryEntry[]) => {
    for (const settle of runWaitersRef.current) {
      if (settle(entries)) runWaitersRef.current.delete(settle)
    }
  }, [])

  const { data: zfsNodes } = useZfsNodes()
  const { data: agents = [], isLoading, isError } = useQuery({
    queryKey: AGENTS_INVENTORY_QUERY_KEY,
    queryFn: async () => {
      const entries = await listAgentsInventory()
      recordBaseline(entries)
      settleRunWaiters(entries)
      return entries
    },
  })

  // The worker sweep publishes a fresh snapshot over the WebSocket, so the table updates without polling.
  useMuxChannel(agentInventoryChannel, {
    onData: useCallback(
      (snapshot: { entries: AgentInventoryEntry[] }) => {
        recordBaseline(snapshot.entries)
        queryClient.setQueryData(AGENTS_INVENTORY_QUERY_KEY, snapshot.entries)
        settleRunWaiters(snapshot.entries)
        for (const entry of snapshot.entries) {
          const startedAt = startedHereRef.current[entry.id]
          const toast = startedAt === undefined ? undefined : endedUpdateToast(entry, startedAt)
          if (toast === undefined) continue
          delete startedHereRef.current[entry.id]
          if (toast !== null) showToast(toast, 'error')
        }
      },
      [queryClient, recordBaseline, settleRunWaiters, showToast],
    ),
    serviceErrorMessage: 'Agent inventory stream unavailable',
  })

  const updatingHostIds = new Set<number>()
  const enrollingHostIds = new Set<number>()
  const feedbackByHost: Record<number, AgentRowFeedback> = {}
  for (const agent of agents) {
    const shown = newest(
      rowUpdateFeedback(agent, baselineFor(baselineByHost, agent, 'update')),
      rowEnrollmentFeedback(agent, baselineFor(enrollmentBaselineByHost, agent, 'enrollment')),
      localByHost[agent.id],
    )
    if (shown) feedbackByHost[agent.id] = { severity: shown.severity, message: shown.message }
    if (pendingByHost[agent.id] || agent.update?.state === 'running') updatingHostIds.add(agent.id)
    if (startingEnrollmentByHost[agent.id] || agent.enrollment?.state === 'running') enrollingHostIds.add(agent.id)
  }

  const setLocal = (hostId: number, feedback: TimedFeedback) => setLocalByHost((prev) => ({ ...prev, [hostId]: feedback }))
  const currentEntry = (hostId: number) =>
    queryClient.getQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY)?.find((entry) => entry.id === hostId)

  const updateMutation = useMutation({
    mutationFn: async (hostId: number) => {
      const result = await updateAgent({ data: { hostId } })
      // The fetcher resolves a non-Start response (a proxy or login page) as the result instead of rejecting.
      if (!isUpdateResult(result)) throw new Error('The update call answered with something other than an update result', { cause: result })
      return result
    },
    onMutate: (hostId) => {
      setPendingByHost((prev) => ({ ...prev, [hostId]: true }))
      setLocalByHost((prev) => without(prev, hostId))
      const shownAt = currentEntry(hostId)?.update?.at ?? null
      setBaselineByHost((prev) => ({ ...prev, [hostId]: shownAt }))
    },
    onSuccess: (result, hostId) => {
      setPendingByHost((prev) => without(prev, hostId))
      if (result.healthy) {
        // The result can reach this tab on the live channel before this answer does.
        const toast = endedUpdateToast(currentEntry(hostId), result.at)
        if (toast === undefined) {
          queryClient.setQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY, (entries) => withRunning(entries, 'update', hostId, result.at))
          startedHereRef.current[hostId] = result.at
        } else if (toast !== null) {
          showToast(toast, 'error')
        }
        return
      }
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      const message = hostRunRefusalMessage(result.code)
      setLocal(hostId, { severity: 'error', message, at: result.at })
      showToast(message, 'error')
    },
    onError: (err: unknown, hostId) => {
      setPendingByHost((prev) => without(prev, hostId))
      const message = serverFnErrorMessage(err, UPDATE_CALL_FAILED_MESSAGE)
      setLocal(hostId, { severity: 'error', message, at: latestRunAt(currentEntry(hostId)) })
      showToast(message, 'error')
    },
  })

  function waitForEnd<End>(hostId: number, endOf: (entry: AgentInventoryEntry) => End | undefined): Promise<End> {
    return new Promise((resolve) => {
      const settle = (entries: AgentInventoryEntry[]) => {
        // A host missing from one snapshot may only be missing from a stale one, so it never counts as an end.
        const entry = entries.find((candidate) => candidate.id === hostId)
        const end = entry && endOf(entry)
        if (end === undefined) return false
        resolve(end)
        return true
      }
      runWaitersRef.current.add(settle)
    })
  }

  async function enroll(hostId: number, options: EnrollmentOptions = {}): Promise<EnrollmentStart> {
    setStartingEnrollmentByHost((prev) => ({ ...prev, [hostId]: true }))
    setLocalByHost((prev) => without(prev, hostId))
    const shownAt = currentEntry(hostId)?.enrollment?.at ?? null
    const shownUpdateAt = currentEntry(hostId)?.update?.at ?? ''
    setEnrollmentBaselineByHost((prev) => ({ ...prev, [hostId]: shownAt }))
    try {
      const result = await rotateHostTls({ data: { hostId, ...options } })
      // The fetcher resolves a non-Start response (a proxy or login page) as the result instead of rejecting.
      if (!isEnrollmentStart(result)) throw new Error('The enrollment call answered with something other than a start result', { cause: result })
      if (!result.started) {
        void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
        const refusal = hostRunRefusalMessage(result.code)
        // The refusal carries no start time for the run that holds the host, which ends after whatever this tab showed at the press.
        if (result.code === 'enrollment_already_running') {
          return { started: false, refusal, ended: waitForEnd(hostId, (entry) => endedEnrollment(entry, shownAt ?? '')) }
        }
        setLocal(hostId, { severity: 'error', message: refusal, at: result.at })
        return { started: false, refusal, ended: waitForEnd(hostId, (entry) => (hasEndedUpdate(entry, shownUpdateAt) ? null : undefined)) }
      }
      const ended = waitForEnd(hostId, (entry) => endedEnrollment(entry, result.at))
      // The result can reach this tab on the live channel before this answer does.
      const entries = queryClient.getQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY)
      const current = entries?.find((entry) => entry.id === hostId)
      if (current && endedEnrollment(current, result.at) === undefined) {
        queryClient.setQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY, (cached) => withRunning(cached, 'enrollment', hostId, result.at))
      }
      if (entries) settleRunWaiters(entries)
      return { started: true, ended }
    } catch (err) {
      // A refused value is shown under its field by the form that sent it.
      if (!(err instanceof TaggedServerError && err.code === 'invalid_input')) {
        // The caller words and logs the error it is handed, so this only picks the row's line.
        const message = err instanceof TypeError ? DASHBOARD_UNREACHABLE_MESSAGE : ENROLLMENT_START_FAILED_MESSAGE
        setLocal(hostId, { severity: 'error', message, at: latestRunAt(currentEntry(hostId)) })
      }
      throw err
    } finally {
      setStartingEnrollmentByHost((prev) => without(prev, hostId))
    }
  }

  return {
    agents,
    isLoading,
    isError,
    updatingHostIds,
    enrollingHostIds,
    feedbackByHost,
    zfsNodes: zfsNodes ?? null,
    onUpdate: (hostId) => updateMutation.mutate(hostId),
    onEnroll: enroll,
    onRetry: () => void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY }),
  }
}
