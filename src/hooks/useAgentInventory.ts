import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { checkHostHealth, listAgentsInventory, rotateHostTls, updateAgent } from '@/data/hosts/functions'
import type { AgentInventoryEntry, RotateHostTlsResult, UpdateAgentResult } from '@/data/hosts/functions'
import { shownHealthFailure } from '@/lib/hosts/agent-inventory'
import type { AgentRowFeedback, AgentUpdateResult, AgentUpdateStatus, HostRunRefusalCode } from '@/lib/hosts/agent-inventory'
import { ENROLLMENT_START_FAILED_MESSAGE, enrollmentRowFeedback, hostRunRefusalMessage, type EndedTlsEnrollment } from '@/lib/hosts/enrollment-feedback'
import { hostFailureMessage } from '@/lib/errors/host-failure-copy'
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
  "The dashboard restarted during this update, so its result was not recorded. Check the agent's version here, then use Update agent again if it did not change."

export const AGENT_UPDATE_ERRORED_MESSAGE =
  "The update stopped with an error before its result was known. Check the agent's version here, then use Update agent again if it did not change."

function isRunRefusal(value: object): value is { code: HostRunRefusalCode } {
  return 'code' in value && (value.code === 'update_already_running' || value.code === 'enrollment_already_running')
}

function isUpdateResult(value: unknown): value is UpdateAgentResult {
  if (typeof value !== 'object' || value === null || !('healthy' in value)) return false
  if (!('at' in value) || typeof value.at !== 'string') return false
  if (value.healthy === true) return 'outcome' in value && value.outcome === 'started'
  return value.healthy === false && isRunRefusal(value)
}

function describeUpdateResult(result: AgentUpdateResult, host: Pick<AgentInventoryEntry, 'pending'>): AgentRowFeedback {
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
    message: updateFailureMessage(result.code, result.message, host.pending ? 'halfSetUpRow' : 'updatedRow'),
  }
}

const UPDATE_CALL_FAILED_MESSAGE = "Couldn't start the update. Reload the page, then use Update agent again."

function describeEndedUpdate(update: Exclude<AgentUpdateStatus, { state: 'running' }>, host: Pick<AgentInventoryEntry, 'pending'>): AgentRowFeedback {
  if (update.state === 'interrupted') return { severity: 'error', message: AGENT_UPDATE_INTERRUPTED_MESSAGE }
  if (update.state === 'errored') return { severity: 'error', message: AGENT_UPDATE_ERRORED_MESSAGE }
  return describeUpdateResult(update.result, host)
}

function isEnrollmentStart(value: unknown): value is RotateHostTlsResult {
  if (typeof value !== 'object' || value === null || !('started' in value)) return false
  if (!('at' in value) || typeof value.at !== 'string') return false
  if (value.started === true) return true
  return value.started === false && isRunRefusal(value)
}

interface HostRun {
  id: string
  at: string
  running: boolean
  line: AgentRowFeedback
}

function hostRuns(agent: AgentInventoryEntry): HostRun[] {
  const { update, enrollment } = agent
  const runs: HostRun[] = []
  if (update) {
    const running = update.state === 'running'
    runs.push({ id: `update ${update.state} ${update.at}`, at: update.at, running, line: running ? { severity: 'info', message: AGENT_UPDATE_RUNNING_MESSAGE } : describeEndedUpdate(update, agent) })
  }
  if (enrollment) {
    runs.push({ id: `enrollment ${enrollment.state} ${enrollment.at}`, at: enrollment.at, running: enrollment.state === 'running', line: enrollmentRowFeedback(enrollment, agent) })
  }
  return runs
}

function awaitsConfirmation({ enrollment }: AgentInventoryEntry): boolean {
  return enrollment?.state === 'done' && !enrollment.result.ok && enrollment.result.code === 'plaintext_confirmation_required'
}

interface RowResult {
  line: AgentRowFeedback | null
  health: string
  healthChanged: boolean
}

/** One result per set of runs, so a snapshot that arrives late never overwrites the result of the right one. */
interface HostRow {
  runs: string
  results: Record<string, RowResult>
}

type HostRows = Partial<Record<number, HostRow>>

function healthOf(agent: AgentInventoryEntry): string {
  return `${agent.status} ${agent.failure?.code}`
}

function lineOnLoad(agent: AgentInventoryEntry): AgentRowFeedback | null {
  const blocked = agent.pending && agent.enrollment ? enrollmentRowFeedback(agent.enrollment, agent) : null
  return blocked?.severity === 'error' ? blocked : null
}

/** News is a run this tab has not met, never the latest by time: a server clock can step back. */
function lineOfNews(row: HostRow, runs: HostRun[]): AgentRowFeedback | null {
  const met = Object.keys(row.results)
  const news = runs.filter(({ id }) => !met.some((known) => known.includes(id)))
  if (news.length === 0) return null
  return news.reduce((a, b) => (b.at >= a.at ? b : a)).line
}

function nextRow(row: HostRow | undefined, agent: AgentInventoryEntry): HostRow {
  const health = healthOf(agent)
  const present = hostRuns(agent)
  const runs = present.map(({ id }) => id).join(', ')
  const met = row?.results[runs]
  const result = met
    ? { ...met, health, healthChanged: met.healthChanged || met.health !== health }
    : { line: present.some(({ running }) => running) ? null : row ? lineOfNews(row, present) : lineOnLoad(agent), health, healthChanged: false }
  return { runs, results: { ...row?.results, [runs]: result } }
}

function nextRows(rows: HostRows, agents: AgentInventoryEntry[]): HostRows {
  const next = { ...rows }
  for (const agent of agents) next[agent.id] = nextRow(rows[agent.id], agent)
  return next
}

/** One text per row: a red result gives way to a health failure that is newer than it. */
function shownLine(agent: AgentInventoryEntry, row: HostRow | undefined): AgentRowFeedback | undefined {
  const result = row?.results[row.runs]
  if (result?.line?.severity === 'error' && result.healthChanged && shownHealthFailure(agent)) return undefined
  return result?.line ?? hostRuns(agent).find(({ running }) => running)?.line ?? (awaitsConfirmation(agent) && agent.enrollment ? enrollmentRowFeedback(agent.enrollment, agent) : undefined)
}

/** `seenAt` is the run the row showed at the press: with a clock that stepped back it can be later than `startedAt`. */
function endedEnrollment({ enrollment }: AgentInventoryEntry, seenAt: string | null, startedAt = ''): EndedTlsEnrollment | undefined {
  if (!enrollment || enrollment.state === 'running' || enrollment.at === seenAt || enrollment.at <= startedAt) return undefined
  return enrollment
}

function hasEndedUpdate({ update }: AgentInventoryEntry, seenAt: string | null): boolean {
  return update !== null && update.state !== 'running' && update.at !== seenAt
}

export interface EnrollmentOptions {
  agentUrl?: string
  acceptPlaintextEnrollment?: boolean
}

/** `ended` never settles for a host removed mid-run, and is null when an agent update holds the host. */
export type EnrollmentStart =
  | { started: true; ended: Promise<EndedTlsEnrollment> }
  | { started: false; refusal: string; ended: Promise<EndedTlsEnrollment | null> }

type RunKey = 'update' | 'enrollment'

function withRunning(entries: AgentInventoryEntry[] | undefined, key: RunKey, hostId: number, at: string, seenAt: string | null) {
  const running = { state: 'running', at } as const satisfies NonNullable<AgentInventoryEntry[RunKey]>
  return entries?.map((entry) => (entry.id === hostId && (entry[key]?.at ?? null) === seenAt ? { ...entry, [key]: running } : entry))
}

function without<V>(byHost: Partial<Record<number, V>>, hostId: number): Partial<Record<number, V>> {
  const rest = { ...byHost }
  delete rest[hostId]
  return rest
}

const NO_AGENTS: AgentInventoryEntry[] = []

export interface AgentInventoryState {
  agents: AgentInventoryEntry[]
  isLoading: boolean
  isError: boolean
  updatingHostIds: ReadonlySet<number>
  enrollingHostIds: ReadonlySet<number>
  feedbackByHost: Partial<Record<number, AgentRowFeedback>>
  checkingHostIds: ReadonlySet<number>
  /** null until the ZFS node list has loaded, so no agent is told to add a node it may already have. */
  zfsNodes: ZfsNodeSummary[] | null
  onCheck: (hostId: number) => void
  onUpdate: (hostId: number) => void
  onEnroll: (hostId: number, options?: EnrollmentOptions) => Promise<EnrollmentStart>
  onRetry: () => void
}

export function useAgentInventory(): AgentInventoryState {
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const [pendingByHost, setPendingByHost] = useState<Partial<Record<number, true>>>({})
  const [seen, setSeen] = useState<{ agents: AgentInventoryEntry[]; rows: HostRows }>({ agents: NO_AGENTS, rows: {} })
  const [checkingHostIds, setCheckingHostIds] = useState<ReadonlySet<number>>(new Set())
  const [startingEnrollmentByHost, setStartingEnrollmentByHost] = useState<Partial<Record<number, true>>>({})
  const runWaitersRef = useRef(new Set<(entries: AgentInventoryEntry[]) => boolean>())

  const settleRunWaiters = useCallback((entries: AgentInventoryEntry[]) => {
    for (const settle of runWaitersRef.current) {
      if (settle(entries)) runWaitersRef.current.delete(settle)
    }
  }, [])

  const { data: zfsNodes } = useZfsNodes()
  const { data: agents = NO_AGENTS, isLoading, isError } = useQuery({
    queryKey: AGENTS_INVENTORY_QUERY_KEY,
    queryFn: async () => {
      const entries = await listAgentsInventory()
      settleRunWaiters(entries)
      return entries
    },
  })

  // The worker sweep publishes a fresh snapshot over the WebSocket, so the table updates without polling.
  useMuxChannel(agentInventoryChannel, {
    onData: useCallback(
      (snapshot: { entries: AgentInventoryEntry[] }) => {
        queryClient.setQueryData(AGENTS_INVENTORY_QUERY_KEY, snapshot.entries)
        settleRunWaiters(snapshot.entries)
      },
      [queryClient, settleRunWaiters],
    ),
    serviceErrorMessage: 'Agent inventory stream unavailable',
  })

  const rows = agents === seen.agents ? seen.rows : nextRows(seen.rows, agents)
  if (agents !== seen.agents) setSeen({ agents, rows })

  const updatingHostIds = new Set<number>()
  const enrollingHostIds = new Set<number>()
  const feedbackByHost: Partial<Record<number, AgentRowFeedback>> = {}
  for (const agent of agents) {
    const line = shownLine(agent, rows[agent.id])
    if (line) feedbackByHost[agent.id] = line
    if (pendingByHost[agent.id] || agent.update?.state === 'running') updatingHostIds.add(agent.id)
    if (startingEnrollmentByHost[agent.id] || agent.enrollment?.state === 'running') enrollingHostIds.add(agent.id)
  }

  const currentEntry = (hostId: number) =>
    queryClient.getQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY)?.find((entry) => entry.id === hostId)

  const onPageRef = useRef(false)
  useEffect(() => {
    onPageRef.current = true
    return () => { onPageRef.current = false }
  }, [])

  const toastUnlessOnRow = (message: string, onRow: boolean) => {
    if (!onRow || !onPageRef.current) showToast(message, 'error')
  }

  const setLine = (hostId: number, next: (shown: AgentRowFeedback | null) => AgentRowFeedback | null) =>
    setSeen((prev) => {
      const row = prev.rows[hostId]
      const result = row?.results[row.runs]
      if (!row || !result) return prev
      const results = { ...row.results, [row.runs]: { ...result, line: next(result.line), healthChanged: false } }
      return { ...prev, rows: { ...prev.rows, [hostId]: { ...row, results } } }
    })

  const showStartFailure = (hostId: number, message: string) => {
    setLine(hostId, () => ({ severity: 'error', message }))
    toastUnlessOnRow(message, currentEntry(hostId) !== undefined)
  }

  const updateMutation = useMutation({
    mutationFn: async (hostId: number) => {
      const result = await updateAgent({ data: { hostId } })
      // The fetcher resolves a non-Start response (a proxy or login page) as the result instead of rejecting.
      if (!isUpdateResult(result)) throw new Error('The update call answered with something other than an update result', { cause: result })
      return result
    },
    onMutate: (hostId) => {
      setPendingByHost((prev) => ({ ...prev, [hostId]: true }))
      setLine(hostId, () => null)
      return { seenAt: currentEntry(hostId)?.update?.at ?? null }
    },
    onSuccess: (result, hostId, { seenAt }) => {
      setPendingByHost((prev) => without(prev, hostId))
      if (result.healthy) {
        queryClient.setQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY, (entries) => withRunning(entries, 'update', hostId, result.at, seenAt))
        return
      }
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      showToast(hostRunRefusalMessage(result.code), 'error')
    },
    onError: (err: unknown, hostId) => {
      setPendingByHost((prev) => without(prev, hostId))
      showStartFailure(hostId, serverFnErrorMessage(err, UPDATE_CALL_FAILED_MESSAGE))
    },
  })

  const checkMutation = useMutation({
    mutationFn: (hostId: number) => checkHostHealth({ data: { hostId } }),
    onMutate: (hostId) => {
      setLine(hostId, (shown) => (shown?.severity === 'error' ? null : shown))
      setCheckingHostIds((prev) => new Set(prev).add(hostId))
    },
    onSettled: (_result, _err, hostId) => {
      setCheckingHostIds((prev) => {
        const next = new Set(prev)
        next.delete(hostId)
        return next
      })
    },
    onSuccess: async (result, hostId) => {
      const refreshed = queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      if (result.healthy) {
        showToast(`Host is healthy${result.version ? ` (v${result.version})` : ''}`, 'success')
        return
      }
      await refreshed
      const entry = currentEntry(hostId)
      toastUnlessOnRow(hostFailureMessage(result.code, result.message), entry !== undefined && shownHealthFailure(entry)?.code === result.code)
    },
    onError: (err: unknown) => {
      showToast(err instanceof Error ? err.message : 'Health check failed', 'error')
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
    setLine(hostId, () => null)
    const seenAt = currentEntry(hostId)?.enrollment?.at ?? null
    const seenUpdateAt = currentEntry(hostId)?.update?.at ?? null
    try {
      const result = await rotateHostTls({ data: { hostId, ...options } })
      if (!isEnrollmentStart(result)) throw new Error('The enrollment call answered with something other than a start result', { cause: result })
      if (!result.started) {
        void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
        const refusal = hostRunRefusalMessage(result.code)
        if (result.code === 'enrollment_already_running') {
          return { started: false, refusal, ended: waitForEnd(hostId, (entry) => endedEnrollment(entry, seenAt)) }
        }
        return { started: false, refusal, ended: waitForEnd(hostId, (entry) => (hasEndedUpdate(entry, seenUpdateAt) ? null : undefined)) }
      }
      const ended = waitForEnd(hostId, (entry) => endedEnrollment(entry, seenAt, result.at))
      const entries = queryClient.setQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY, (cached) => withRunning(cached, 'enrollment', hostId, result.at, seenAt))
      if (entries) settleRunWaiters(entries)
      return { started: true, ended }
    } catch (err) {
      if (!(err instanceof TaggedServerError && err.field === 'agentUrl')) {
        showStartFailure(hostId, err instanceof TypeError ? DASHBOARD_UNREACHABLE_MESSAGE : ENROLLMENT_START_FAILED_MESSAGE)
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
    checkingHostIds,
    zfsNodes: zfsNodes ?? null,
    onCheck: (hostId) => checkMutation.mutate(hostId),
    onUpdate: (hostId) => updateMutation.mutate(hostId),
    onEnroll: enroll,
    onRetry: () => void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY }),
  }
}
