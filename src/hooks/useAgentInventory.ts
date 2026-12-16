import { useCallback, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { listAgentsInventory, updateAgent } from '@/data/hosts/functions'
import type { AgentInventoryEntry, UpdateAgentResult } from '@/data/hosts/functions'
import type { AgentUpdateResult } from '@/lib/hosts/agent-inventory'
import { updateFailureMessage } from '@/lib/errors/agent-route-failure-copy'
import { serverFnErrorMessage } from '@/lib/errors/server-fn-error-copy'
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

export type AgentRowFeedback = {
  severity: 'success' | 'info' | 'error'
  message: string
}

function isUpdateResult(value: unknown): value is UpdateAgentResult {
  if (typeof value !== 'object' || value === null || !('healthy' in value)) return false
  if (!('at' in value) || typeof value.at !== 'string') return false
  if (value.healthy === true) return 'outcome' in value && value.outcome === 'started'
  return value.healthy === false && 'code' in value && value.code === 'update_already_running'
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

function withRunningUpdate(entries: AgentInventoryEntry[] | undefined, hostId: number, at: string) {
  return entries?.map((entry) =>
    entry.id === hostId && (entry.update === null || entry.update.at < at) ? { ...entry, update: { state: 'running' as const, at } } : entry,
  )
}

export interface AgentInventoryState {
  agents: AgentInventoryEntry[]
  isLoading: boolean
  isError: boolean
  updatingHostIds: ReadonlySet<number>
  feedbackByHost: Record<number, AgentRowFeedback>
  /** null until the ZFS node list has loaded, so no agent is told to add a node it may already have. */
  zfsNodes: ZfsNodeSummary[] | null
  onUpdate: (hostId: number) => void
  onRetry: () => void
}

export function useAgentInventory(): AgentInventoryState {
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const [pendingByHost, setPendingByHost] = useState<Partial<Record<number, true>>>({})
  const [localByHost, setLocalByHost] = useState<Partial<Record<number, TimedFeedback>>>({})
  const [baselineByHost, setBaselineByHost] = useState<Partial<Record<number, string | null>>>({})
  const startedHereRef = useRef<Partial<Record<number, string>>>({})

  const recordBaseline = useCallback((entries: AgentInventoryEntry[]) => {
    setBaselineByHost((prev) => {
      const unseen = entries.filter((entry) => !(entry.id in prev))
      return unseen.length === 0 ? prev : { ...prev, ...Object.fromEntries(unseen.map((entry) => [entry.id, entry.update?.at ?? null])) }
    })
  }, [])

  const { data: zfsNodes } = useZfsNodes()
  const { data: agents = [], isLoading, isError } = useQuery({
    queryKey: AGENTS_INVENTORY_QUERY_KEY,
    queryFn: async () => {
      const entries = await listAgentsInventory()
      recordBaseline(entries)
      return entries
    },
  })

  // The worker sweep publishes a fresh snapshot over the WebSocket, so the table updates without polling.
  useMuxChannel(agentInventoryChannel, {
    onData: useCallback(
      (snapshot: { entries: AgentInventoryEntry[] }) => {
        recordBaseline(snapshot.entries)
        queryClient.setQueryData(AGENTS_INVENTORY_QUERY_KEY, snapshot.entries)
        for (const entry of snapshot.entries) {
          const startedAt = startedHereRef.current[entry.id]
          const toast = startedAt === undefined ? undefined : endedUpdateToast(entry, startedAt)
          if (toast === undefined) continue
          delete startedHereRef.current[entry.id]
          if (toast !== null) showToast(toast, 'error')
        }
      },
      [queryClient, recordBaseline, showToast],
    ),
    serviceErrorMessage: 'Agent inventory stream unavailable',
  })

  const updatingHostIds = new Set<number>()
  const feedbackByHost: Record<number, AgentRowFeedback> = {}
  for (const agent of agents) {
    const baselineAt = agent.id in baselineByHost ? (baselineByHost[agent.id] ?? null) : (agent.update?.at ?? null)
    const fromRow = rowUpdateFeedback(agent, baselineAt)
    const local = localByHost[agent.id]
    const shown = local && (!fromRow || local.at >= fromRow.at) ? local : fromRow
    if (shown) feedbackByHost[agent.id] = { severity: shown.severity, message: shown.message }
    if (pendingByHost[agent.id] || agent.update?.state === 'running') updatingHostIds.add(agent.id)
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
      setLocalByHost(({ [hostId]: _cleared, ...rest }) => rest)
      const shownAt = currentEntry(hostId)?.update?.at ?? null
      setBaselineByHost((prev) => ({ ...prev, [hostId]: shownAt }))
    },
    onSuccess: (result, hostId) => {
      setPendingByHost(({ [hostId]: _done, ...rest }) => rest)
      if (result.healthy) {
        // The result can reach this tab on the live channel before this answer does.
        const toast = endedUpdateToast(currentEntry(hostId), result.at)
        if (toast === undefined) {
          queryClient.setQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY, (entries) => withRunningUpdate(entries, hostId, result.at))
          startedHereRef.current[hostId] = result.at
        } else if (toast !== null) {
          showToast(toast, 'error')
        }
        return
      }
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      const message = updateFailureMessage(result.code, result.message)
      setLocal(hostId, { severity: 'error', message, at: result.at })
      showToast(message, 'error')
    },
    onError: (err: unknown, hostId) => {
      setPendingByHost(({ [hostId]: _done, ...rest }) => rest)
      const message = serverFnErrorMessage(err, UPDATE_CALL_FAILED_MESSAGE)
      setLocal(hostId, { severity: 'error', message, at: currentEntry(hostId)?.update?.at ?? '' })
      showToast(message, 'error')
    },
  })

  return {
    agents,
    isLoading,
    isError,
    updatingHostIds,
    feedbackByHost,
    zfsNodes: zfsNodes ?? null,
    onUpdate: (hostId) => updateMutation.mutate(hostId),
    onRetry: () => void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY }),
  }
}
