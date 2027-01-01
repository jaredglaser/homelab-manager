import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createPendingHost, removeHost, updateHost, getHostPublicJwk, rotateHostKeypair } from '@/data/hosts/functions'
import { DockerHostsCardView, type AddHostDialogState } from '@/components/hosts/DockerHostsCardView'
import type { PendingHostState } from '@/components/hosts/AddHostWizard'
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import { AGENTS_INVENTORY_QUERY_KEY, useAgentInventory } from '@/hooks/useAgentInventory'
import { ENROLLMENT_START_FAILED_MESSAGE, VERIFY_ERRORED_MESSAGE, VERIFY_INTERRUPTED_MESSAGE } from '@/lib/hosts/enrollment-feedback'
import { useDockerInventory } from '@/hooks/useDockerInventory'
import { stacksQuery } from '@/components/stacks/stacks-query'
import { useToast } from '@/hooks/toastAtom'
import { tlsFailureGuidance, type TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import {
  HOST_CREATE_FAILED_MESSAGE,
  HOST_NAME_TAKEN_MESSAGE,
  HOST_UPDATE_FAILED_MESSAGE,
  isHostGone,
  isHostRemovalNoOp,
  removalFailureMessage,
  serverFailureCopy,
  stalePendingHostRemovalFailedMessage,
  type ServerFailureCopy,
} from '@/lib/errors/server-fn-error-copy'

export default function DockerHostsCard() {
  const queryClient = useQueryClient()
  const inventory = useAgentInventory()
  const hosts = inventory.agents
  const { data: stacks } = useQuery(stacksQuery)
  const containers = useDockerInventory()
  const [addDialog, setAddDialog] = useState<AddHostDialogState | null>(null)
  const addDialogOpensRef = useRef(0)
  const { showToast } = useToast()
  const [pendingHost, setPendingHost] = useState<PendingHostState | null>(null)
  const [provisionError, setProvisionError] = useState<TlsFailureGuidance | null>(null)
  const [keypairJwkJson, setKeypairJwkJson] = useState<string | null>(null)
  const [keypairFingerprint, setKeypairFingerprint] = useState<string | null>(null)
  const [plaintextQuestions, setPlaintextQuestions] = useState<{ id: number; name: string; askedAt: string }[]>([])
  const [verifyingHostId, setVerifyingHostId] = useState<number | null>(null)

  const runningStacksOn = (hostName: string): string[] | null => {
    if (!Array.isArray(stacks)) return null
    const names = stacks.filter(({ host }) => host === hostName).map(({ name }) => name)
    if (names.length === 0) return []
    // The agent runs in a container itself, so a host without any known container is one the app has not read yet.
    const hostContainers = Array.from(containers.inventory.values()).filter(({ host }) => host === hostName)
    if (hostContainers.length === 0) return null
    const running = new Set(hostContainers.filter(({ state }) => state === 'running' || state === 'restarting').map(({ composeProject }) => composeProject))
    return names.filter((name) => running.has(name)).sort((a, b) => a.localeCompare(b))
  }

  // The snapshot's status is write-once from create-response time, but the server
  // flips the row later (worker sweep, health checks). Destructive actions must
  // re-derive "still pending" from the live host list before they can delete anything.
  const isStillPending = (host: PendingHostState) => {
    const liveHost = hosts.find((h) => h.id === host.id)
    return liveHost ? liveHost.pending : host.status === 'pending'
  }

  // A rename creates the new pending record before dropping the stale one, so a refused new name leaves the stale record and its keypair intact.
  // The stale id rides the mutate variables because a pendingHost closure goes stale once onMutate clears it mid-mutation.
  const createHostMutation = useMutation({
    mutationFn: async ({ name, capabilities, staleHostId, resumeHostId }: { name: string; capabilities: { docker: boolean }; staleHostId: number | null; resumeHostId?: number }) => {
      const result = await createPendingHost({ data: { name, capabilities, resumeHostId } })
      const staleRemovalFailed = staleHostId != null && await removeHost({ data: { hostId: staleHostId, expectStatus: 'pending' } }).then(
        () => false,
        (err: unknown) => {
          if (isHostRemovalNoOp(err)) return false
          console.error(err)
          return true
        },
      )
      return { ...result, staleRemovalFailed }
    },
    onMutate: ({ staleHostId }) => {
      if (staleHostId != null) {
        setPendingHost(null)
      }
      setProvisionError(null)
      return { replacedHost: pendingHost }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
    },
    onSuccess: (result, _variables, context) => {
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      setPendingHost({ id: result.host.id, name: result.host.name, status: result.host.status, publicJwk: result.publicJwk })
      if (result.staleRemovalFailed && context.replacedHost) {
        showToast(stalePendingHostRemovalFailedMessage(context.replacedHost.name), 'warning')
      }
    },
    onError: (_err: unknown, variables, context) => {
      // A failed create never reaches the stale removal, so the old record is alive: re-target it instead of duplicating it.
      if (variables.staleHostId != null && context?.replacedHost?.id === variables.staleHostId) {
        setPendingHost(context.replacedHost)
      }
    },
  })

  const isHostRemoved = (hostId: number) => !inventory.isLoading && !inventory.isError && !hosts.some((host) => host.id === hostId)

  const provisionGenerationRef = useRef(0)
  useEffect(() => () => { provisionGenerationRef.current += 1 }, [])

  async function verify(hostId: number, agentUrl: string): Promise<ServerFailureCopy | null> {
    const generation = ++provisionGenerationRef.current
    const shown = () => generation === provisionGenerationRef.current
    setProvisionError(null)
    setVerifyingHostId(hostId)
    const settle = () => { if (shown()) setVerifyingHostId(null) }
    let start
    try {
      start = await inventory.onEnroll(hostId, { agentUrl })
    } catch (err) {
      settle()
      const refusal = serverFailureCopy(err, { labels: { agentUrl: 'Agent host or IP' }, fallback: ENROLLMENT_START_FAILED_MESSAGE })
      if (refusal.field !== null) {
        if (!shown()) showToast(refusal.message, 'error')
        return refusal
      }
      if (shown()) setProvisionError({ message: refusal.message, retryUseless: true })
      return null
    }
    if (!start.started) {
      settle()
      if (shown()) setProvisionError({ message: start.refusal, retryUseless: true })
      else showToast(start.refusal, 'error')
    }
    void start.ended.then((end) => {
      settle()
      if (!shown()) return
      if (end === null) setProvisionError(null)
      else if (end.state === 'interrupted') setProvisionError({ message: VERIFY_INTERRUPTED_MESSAGE, retryUseless: false })
      else if (end.state === 'errored') setProvisionError({ message: VERIFY_ERRORED_MESSAGE, retryUseless: false })
      else if (!end.result.ok) setProvisionError(tlsFailureGuidance(end.result.code, end.result.message))
      else closeAddDialog()
    })
    return null
  }

  async function rotateTls(host: { id: number; name: string }, acceptPlaintextEnrollment: boolean) {
    let start
    try {
      start = await inventory.onEnroll(host.id, { acceptPlaintextEnrollment })
    } catch (err) {
      console.error(err)
      return
    }
    if (!start.started) {
      showToast(start.refusal, 'error')
      return
    }
    const end = await start.ended
    if (end.state === 'done' && !end.result.ok && end.result.code === 'plaintext_confirmation_required') {
      setPlaintextQuestions((prev) => [...prev, { id: host.id, name: host.name, askedAt: end.at }])
    }
  }

  const plaintextConfirmHost = plaintextQuestions.find(({ id, askedAt }) => hosts.find((host) => host.id === id)?.enrollment?.at === askedAt) ?? null
  const dropPlaintextQuestion = (hostId: number) => setPlaintextQuestions((prev) => prev.filter(({ id }) => id !== hostId))

  const removeMutation = useMutation({
    mutationFn: (hostId: number) =>
      removeHost({ data: { hostId } }).catch((err: unknown) => {
        // Removed from another tab or session first, which is the outcome the operator asked for.
        if (!isHostGone(err)) throw err
        return { success: true }
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      showToast('Host removed', 'success')
    },
  })

  const updateMutation = useMutation({
    // A card mounted again mid-save (the user left the Hosts page and came back) queues its update behind the one still in flight.
    scope: { id: 'docker-host-update' },
    mutationFn: ({ hostId, name, agentUrl }: { hostId: number; name: string; agentUrl: string }) =>
      updateHost({ data: { hostId, name, agentUrl } }),
    onSuccess: (updated) => {
      queryClient.setQueryData<AgentInventoryEntry[]>(AGENTS_INVENTORY_QUERY_KEY, (entries) =>
        entries?.map((entry) => (entry.id === updated.id ? { ...entry, name: updated.name, agentUrl: updated.agentUrl } : entry)))
      void queryClient.invalidateQueries({ queryKey: AGENTS_INVENTORY_QUERY_KEY })
      showToast('Host updated', 'success')
    },
  })

  const viewKeypairMutation = useMutation({
    mutationFn: (hostId: number) => getHostPublicJwk({ data: { hostId } }),
    onSuccess: (result) => {
      setKeypairJwkJson(JSON.stringify(result.publicJwk))
      setKeypairFingerprint(result.fingerprint)
    },
    onError: (err: unknown) => {
      setKeypairJwkJson(null)
      setKeypairFingerprint(null)
      const message = err instanceof Error ? err.message : 'Failed to load keypair'
      showToast(message, 'error')
    },
  })

  const rotateKeypairMutation = useMutation({
    mutationFn: (hostId: number) => rotateHostKeypair({ data: { hostId } }),
    onSuccess: (result) => {
      setKeypairJwkJson(JSON.stringify(result.publicJwk))
      showToast('Keypair rotated. Update AGENT_TRUSTED_PUBKEY on the agent and restart it.', 'warning')
    },
    onError: (err: unknown) => {
      const message = err instanceof Error ? err.message : 'Failed to rotate keypair'
      showToast(message, 'error')
    },
  })

  const createHost = (name: string, capabilities: { docker: boolean }, resumeHostId?: number) => {
    const stale = pendingHost && isStillPending(pendingHost) && pendingHost.name !== name ? pendingHost : null
    return createHostMutation.mutateAsync({ name, capabilities, staleHostId: stale?.id ?? null, resumeHostId }).then(
      () => null,
      (err: unknown) => serverFailureCopy(err, {
        labels: { name: 'Host name' },
        taken: HOST_NAME_TAKEN_MESSAGE,
        fallback: HOST_CREATE_FAILED_MESSAGE,
      }),
    )
  }

  const openAddDialog = (resume: AddHostDialogState['resume']) => {
    addDialogOpensRef.current += 1
    setAddDialog({ key: addDialogOpensRef.current, resume })
  }

  // Forgetting the host here stops the next host added from replacing it as a rename.
  const closeAddDialog = () => {
    provisionGenerationRef.current += 1
    setVerifyingHostId(null)
    setAddDialog(null)
    setPendingHost(null)
    setProvisionError(null)
  }

  return (
    <DockerHostsCardView
      agents={hosts}
      isLoading={inventory.isLoading}
      isError={inventory.isError}
      onRetry={inventory.onRetry}
      updatingHostIds={inventory.updatingHostIds}
      enrollingHostIds={inventory.enrollingHostIds}
      feedbackByHost={inventory.feedbackByHost}
      zfsNodes={inventory.zfsNodes}
      runningStacksOn={runningStacksOn}
      onUpdateAgent={inventory.onUpdate}
      addDialog={addDialog}
      onOpenAdd={() => openAddDialog(null)}
      onFinishSetup={(host) => {
        openAddDialog({ id: host.id, name: host.name })
        void createHost(host.name, { docker: true }, host.id).then((refusal) => {
          if (!refusal) return
          closeAddDialog()
          showToast(refusal.message, 'error')
        })
      }}
      onCloseAdd={closeAddDialog}
      onCreateHost={(name, capabilities) => createHost(name, capabilities, pendingHost?.name === name ? pendingHost.id : undefined)}
      isCreating={createHostMutation.isPending}
      isProvisioning={pendingHost !== null && ((verifyingHostId === pendingHost.id && !isHostRemoved(pendingHost.id)) || inventory.enrollingHostIds.has(pendingHost.id))}
      provisionError={provisionError}
      pendingHost={pendingHost}
      onVerify={verify}
      onRemove={(host) => removeMutation.mutateAsync(host.id).then(() => null, (err: unknown) => removalFailureMessage(err, host.name))}
      removingHostId={removeMutation.isPending ? removeMutation.variables : null}
      onUpdate={(hostId, name, agentUrl) =>
        updateMutation.mutateAsync({ hostId, name, agentUrl }).then(() => null, (err: unknown) => {
          const refusal = serverFailureCopy(err, {
            labels: { agentUrl: 'Agent URL' },
            fallback: HOST_UPDATE_FAILED_MESSAGE,
          })
          if (refusal.field === null) showToast(refusal.message, 'error')
          return refusal
        })
      }
      isUpdating={updateMutation.isPending}
      onHealthCheck={(hostId) => inventory.onCheck(hostId)}
      checkingHostIds={inventory.checkingHostIds}
      onViewKeypair={(hostId) => {
        setKeypairJwkJson(null)
        viewKeypairMutation.mutate(hostId)
      }}
      keypairLoading={viewKeypairMutation.isPending}
      onRotateKeypair={(hostId) => rotateKeypairMutation.mutate(hostId)}
      keypairRotating={rotateKeypairMutation.isPending}
      keypairJwkJson={keypairJwkJson}
      keypairFingerprint={keypairFingerprint}
      onRotateTls={(host) => void rotateTls(host, false)}
      plaintextConfirmHost={plaintextConfirmHost}
      onConfirmPlaintextEnrollment={(host) => {
        dropPlaintextQuestion(host.id)
        void rotateTls(host, true)
      }}
      onCancelPlaintextEnrollment={(host) => dropPlaintextQuestion(host.id)}
    />
  )
}
