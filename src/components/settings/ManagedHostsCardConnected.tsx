import { useState, useRef } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { listHosts, createPendingHost, removeHost, checkHostHealth, updateHost, getHostPublicJwk, rotateHostKeypair, rotateHostTls } from '@/data/hosts/functions'
import { ManagedHostsCardView } from '@/components/settings/ManagedHostsCard'
import type { PendingHostState } from '@/components/settings/AddHostWizard'
import type { HostListItem } from '@/lib/hosts/host-utils'
import { useToast } from '@/hooks/toastAtom'
import { tlsFailureGuidance, type TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import { hostFailureMessage } from '@/lib/errors/host-failure-copy'
import {
  HOST_CREATE_FAILED_MESSAGE,
  HOST_NAME_TAKEN_MESSAGE,
  HOST_UPDATE_FAILED_MESSAGE,
  HOST_VERIFY_FAILED_MESSAGE,
  serverFailureCopy,
  type ServerFailureCopy,
} from '@/lib/errors/server-fn-error-copy'

const HOSTS_QUERY_KEY = ['managed-hosts'] as const

// A not-found or no-longer-pending removal is an idempotent no-op: the record is already gone or survived on the server, so discard and stale-removal treat it as success. The matcher matches the exact server message shapes.
const isRemovalNoOp = (err: unknown) => err instanceof Error && (/^Host with id \d+ not found$/.test(err.message) || /^Host .+ is no longer pending$/.test(err.message))

export function ManagedHostsCard({ filterHostName }: { filterHostName?: string } = {}) {
  const queryClient = useQueryClient()
  const [checkingHostIds, setCheckingHostIds] = useState<Set<number>>(new Set())
  const { showToast } = useToast()
  const [pendingHost, setPendingHost] = useState<PendingHostState | null>(null)
  const [provisionError, setProvisionError] = useState<TlsFailureGuidance | null>(null)
  const [keypairJwkJson, setKeypairJwkJson] = useState<string | null>(null)
  const [keypairFingerprint, setKeypairFingerprint] = useState<string | null>(null)
  const [rotatingTlsHostIds, setRotatingTlsHostIds] = useState<Set<number>>(new Set())

  const { data: hosts = [], isLoading } = useQuery({
    queryKey: HOSTS_QUERY_KEY,
    queryFn: () => listHosts(),
  })

  // The snapshot's status is write-once from create-response time, but the server
  // flips the row later (worker sweep, health checks). Destructive actions must
  // re-derive "still pending" from the hosts query before they can delete anything.
  const isStillPending = (host: PendingHostState) => {
    const liveHost = hosts.find((h) => h.id === host.id)
    return (liveHost?.status ?? host.status) === 'pending'
  }

  // A rename creates the new pending record before dropping the stale one, so a refused new name leaves the stale record and its keypair intact.
  // The stale id rides the mutate variables because a pendingHost closure goes stale once onMutate clears it mid-mutation.
  const createHostMutation = useMutation({
    mutationFn: async ({ name, capabilities, staleHostId, resumeHostId }: { name: string; capabilities: { docker: boolean; zfs: boolean }; staleHostId: number | null; resumeHostId?: number }) => {
      const result = await createPendingHost({ data: { name, capabilities, resumeHostId } })
      const staleRemovalFailed = staleHostId != null && await removeHost({ data: { hostId: staleHostId, expectStatus: 'pending' } }).then(
        () => false,
        (err: unknown) => {
          if (isRemovalNoOp(err)) return false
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
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
    },
    onSuccess: (result, _variables, context) => {
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
      setPendingHost({ id: result.host.id, name: result.host.name, status: result.host.status, publicJwk: result.publicJwk })
      if (result.staleRemovalFailed && context.replacedHost) {
        showToast(`The old pending host "${context.replacedHost.name}" could not be removed. Remove it from the host list.`, 'warning')
      }
    },
    onError: (_err: unknown, variables, context) => {
      // A failed create never reaches the stale removal, so the old record is alive: re-target it instead of duplicating it.
      if (variables.staleHostId != null && context?.replacedHost?.id === variables.staleHostId) {
        setPendingHost(context.replacedHost)
      }
    },
  })

  // The handler persists the candidate URL only when provisioning with it succeeds
  // (storing the https-flipped URL), so a failed verify never writes a dead address.
  const provisionGenerationRef = useRef(0)
  // A host whose agent serves plain HTTP is enrolled on trust, so it takes a second deliberate click.
  const [plaintextConfirmHostIds, setPlaintextConfirmHostIds] = useState<Set<number>>(new Set())
  const provisionMutation = useMutation({
    mutationFn: async ({ hostId, agentUrl, generation }: { hostId: number; agentUrl: string; generation: number }) => {
      const result = await rotateHostTls({
        data: { hostId, agentUrl, acceptPlaintextEnrollment: plaintextConfirmHostIds.has(hostId) },
      })
      return { result, generation, hostId }
    },
    onSuccess: ({ result, generation, hostId }) => {
      // A stale completion (the operator cancelled or re-ran) must not act.
      if (generation !== provisionGenerationRef.current) return
      if (!result.ok) {
        // A plaintext enrollment needs the operator's explicit consent before anything changes.
        if (result.code === 'plaintext_confirmation_required') {
          setPlaintextConfirmHostIds((prev) => new Set(prev).add(hostId))
        }
        setProvisionError(tlsFailureGuidance(result.code, result.message))
        return
      }
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
      setProvisionError(null)
      setPlaintextConfirmHostIds((prev) => {
        if (!prev.has(result.hostId)) return prev
        const next = new Set(prev)
        next.delete(result.hostId)
        return next
      })
      showToast(
        result.enrolledOverPlainHttp
          ? `Host verified. The agent is served over ${result.agentUrl}. It had no certificate, so the new one was accepted on first use over plain HTTP. Compare the fingerprint in this host's keypair dialog with the one the agent prints at startup (docker logs hlm-agent).`
          : `Host verified. The agent is served over ${result.agentUrl}.`,
        result.enrolledOverPlainHttp ? 'warning' : 'success',
      )
    },
  })

  const settleCancelledRunRef = useRef<(() => void) | null>(null)

  async function verify(hostId: number, agentUrl: string): Promise<ServerFailureCopy | null> {
    const generation = ++provisionGenerationRef.current
    setProvisionError(null)
    // A cancel settles the run at once, so the Verify step is free again without waiting for the abandoned request.
    const cancelled = new Promise<void>((resolve) => { settleCancelledRunRef.current = resolve })
    try {
      await Promise.race([provisionMutation.mutateAsync({ hostId, agentUrl, generation }), cancelled])
      return null
    } catch (err) {
      // A late throw after a cancel or a re-run must not resurface.
      if (generation !== provisionGenerationRef.current) return null
      const refusal = serverFailureCopy(err, { labels: { agentUrl: 'Agent host or IP' }, fallback: HOST_VERIFY_FAILED_MESSAGE })
      if (refusal.field !== null) return refusal
      setProvisionError({ message: refusal.message, retryUseless: false })
      return null
    }
  }

  const cancelVerification = () => {
    settleCancelledRunRef.current?.()
    // Supersede the in-flight run so its late completion cannot act.
    provisionGenerationRef.current += 1
    provisionMutation.reset()
    setProvisionError(null)
  }

  const discardPendingHost = () => {
    if (pendingHost && isStillPending(pendingHost)) {
      const hostId = pendingHost.id
      void removeHost({ data: { hostId, expectStatus: 'pending' } })
        .catch((err: unknown) => {
          // The row may already be gone or no longer pending, which makes discard a no-op, not a failure.
          if (!isRemovalNoOp(err)) throw err
        })
        .then(() => {
          void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
          setPendingHost((current) => (current?.id === hostId ? null : current))
          setProvisionError(null)
        })
        .catch((err: unknown) => {
          showToast(err instanceof Error ? err.message : 'Failed to remove host', 'error')
        })
      return
    }
    setPendingHost(null)
    setProvisionError(null)
  }

  const removeMutation = useMutation({
    mutationFn: (hostId: number) => removeHost({ data: { hostId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
      showToast('Host removed', 'success')
    },
    onError: (err: unknown) => {
      const message = err instanceof Error ? err.message : 'Failed to remove host'
      showToast(message, 'error')
    },
  })

  const updateMutation = useMutation({
    // The settings page and the host page each mount this card, so an update queues behind one still in flight from the other.
    scope: { id: 'managed-host-update' },
    mutationFn: ({ hostId, name, agentUrl }: { hostId: number; name: string; agentUrl: string }) =>
      updateHost({ data: { hostId, name, agentUrl } }),
    onSuccess: (updated) => {
      queryClient.setQueryData<HostListItem[]>(HOSTS_QUERY_KEY, (hosts) => hosts?.map((h) => (h.id === updated.id ? updated : h)))
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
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

  const rotateTlsMutation = useMutation({
    mutationFn: (hostId: number) => {
      setRotatingTlsHostIds((prev) => new Set(prev).add(hostId))
      return rotateHostTls({ data: { hostId } })
    },
    onSuccess: (result, hostId) => {
      setRotatingTlsHostIds((prev) => { const next = new Set(prev); next.delete(hostId); return next })
      if (!result.ok) {
        const guidance = tlsFailureGuidance(result.code, result.message)
        showToast(
          guidance.retryUseless ? guidance.message : `${guidance.message} Use Rotate TLS on this host's row to try again.`,
          'error',
        )
        return
      }
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
      showToast(`TLS certificate rotated for ${result.agentUrl}. The agent is now serving the new certificate.`, 'success')
    },
    onError: (err: unknown, hostId: number) => {
      setRotatingTlsHostIds((prev) => { const next = new Set(prev); next.delete(hostId); return next })
      const message = err instanceof Error ? err.message : 'Failed to rotate the TLS certificate'
      showToast(message, 'error')
    },
  })

  const healthMutation = useMutation({
    mutationFn: (hostId: number) => {
      setCheckingHostIds(prev => new Set(prev).add(hostId))
      return checkHostHealth({ data: { hostId } })
    },
    onSuccess: (result, hostId) => {
      setCheckingHostIds(prev => { const next = new Set(prev); next.delete(hostId); return next })
      void queryClient.invalidateQueries({ queryKey: HOSTS_QUERY_KEY })
      if (result.healthy) {
        showToast(`Host is healthy${result.version ? ` (v${result.version})` : ''}`, 'success')
      } else {
        showToast(hostFailureMessage(result.code, result.message), 'error')
      }
    },
    onError: (err: unknown, hostId: number) => {
      setCheckingHostIds(prev => { const next = new Set(prev); next.delete(hostId); return next })
      const message = err instanceof Error ? err.message : 'Health check failed'
      showToast(message, 'error')
    },
  })

  const filteredHosts = filterHostName
    ? hosts.filter((h) => h.name === filterHostName)
    : hosts

  return (
    <ManagedHostsCardView
      hosts={filteredHosts}
      isLoading={isLoading}
      onCreateHost={(name, capabilities) => {
        const stale = pendingHost && isStillPending(pendingHost) && pendingHost.name !== name ? pendingHost : null
        const resumeHostId = pendingHost?.name === name ? pendingHost.id : undefined
        return createHostMutation.mutateAsync({ name, capabilities, staleHostId: stale?.id ?? null, resumeHostId }).then(
          () => null,
          (err: unknown) => serverFailureCopy(err, {
            labels: { name: 'Host name' },
            taken: HOST_NAME_TAKEN_MESSAGE,
            fallback: HOST_CREATE_FAILED_MESSAGE,
          }),
        )
      }}
      isCreating={createHostMutation.isPending}
      isProvisioning={provisionMutation.isPending}
      provisionError={provisionError}
      pendingHost={pendingHost}
      onVerify={verify}
      onCancelVerify={cancelVerification}
      onDiscard={discardPendingHost}
      onRemove={(hostId) => removeMutation.mutate(hostId)}
      isRemoving={removeMutation.isPending}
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
      onHealthCheck={(hostId) => healthMutation.mutate(hostId)}
      checkingHostIds={checkingHostIds}
      onViewKeypair={(hostId) => {
        setKeypairJwkJson(null)
        viewKeypairMutation.mutate(hostId)
      }}
      keypairLoading={viewKeypairMutation.isPending}
      onRotateKeypair={(hostId) => rotateKeypairMutation.mutate(hostId)}
      keypairRotating={rotateKeypairMutation.isPending}
      keypairJwkJson={keypairJwkJson}
      keypairFingerprint={keypairFingerprint}
      onRotateTls={(hostId) => rotateTlsMutation.mutate(hostId)}
      rotatingTlsHostIds={rotatingTlsHostIds}
    />
  )
}
