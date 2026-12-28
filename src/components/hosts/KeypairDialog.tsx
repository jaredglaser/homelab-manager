import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from '@/components/ui/dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CodeBlock } from '@/components/shared/CodeBlock'
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import { Spinner } from '@/components/ui/spinner';

interface KeypairDialogProps {
  open: boolean
  host: Pick<AgentInventoryEntry, 'id' | 'name' | 'agentUrl'> | null
  publicJwkJson: string | null
  /** Absent when the caller has no certificate store, or the host has no pinned certificate. */
  fingerprint?: string | null
  isLoading: boolean
  isRotating: boolean
  onView: (hostId: number) => void
  onRotate: (hostId: number) => void
  onClose: () => void
}

export function KeypairDialog({
  open,
  host,
  publicJwkJson,
  fingerprint,
  isLoading,
  isRotating,
  onView,
  onRotate,
  onClose,
}: KeypairDialogProps) {
  const [confirmingRotate, setConfirmingRotate] = useState(false)
  const [rotated, setRotated] = useState(false)
  const warningRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { warningRef.current?.scrollIntoView({ block: 'nearest' }) }, [confirmingRotate])

  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setConfirmingRotate(false)
      setRotated(false)
      if (host) onView(host.id)
    }
  }

  const [prevHostId, setPrevHostId] = useState(host?.id)
  if (host?.id !== prevHostId) {
    setPrevHostId(host?.id)
    setConfirmingRotate(false)
    setRotated(false)
  }

  // The rotation mutation swaps the displayed JWK on success; leaving the
  // confirm state armed would turn every further click into another rotation.
  const [prevJwkJson, setPrevJwkJson] = useState(publicJwkJson)
  if (publicJwkJson !== prevJwkJson) {
    setPrevJwkJson(publicJwkJson)
    if (confirmingRotate) {
      setConfirmingRotate(false)
      setRotated(true)
    }
  }

  function handleRotate() {
    if (!host || isRotating) return
    if (!confirmingRotate) {
      setConfirmingRotate(true)
      return
    }
    onRotate(host.id)
  }

  return (
    <Dialog open={open} busy={isRotating} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <DialogContent>
        <DialogTitle>Agent keypair</DialogTitle>
        <DialogBody className="flex flex-col gap-4 pt-1">
          {isLoading ? (
            <div className="flex items-center gap-2 py-2">
              <Spinner className="size-4" />
              <p className="text-sm text-muted-foreground">Loading keypair…</p>
            </div>
          ) : publicJwkJson ? (
            <>
              <DialogDescription className="px-0">
                Public key for <strong>{host?.name}</strong>. The agent must trust this key via{' '}
                <code>AGENT_TRUSTED_PUBKEY</code> in its environment.
              </DialogDescription>
              <CodeBlock title="Public key" copyLabel="public key" text={publicJwkJson} testId="host-pubkey-display" />
              {fingerprint && (
                <div className="flex flex-col gap-1">
                  <p className="text-xs text-muted-foreground">
                    Pinned certificate fingerprint. Compare it with the one the agent prints at startup
                    (docker logs hlm-agent).
                  </p>
                  <CodeBlock
                    title="Certificate fingerprint"
                    copyLabel="certificate fingerprint"
                    text={fingerprint}
                    testId="host-fingerprint-display"
                  />
                </div>
              )}
              {confirmingRotate && (
                <Alert ref={warningRef} variant="error">
                  <AlertDescription>
                    Rotating replaces the stored keypair. Until you set the new key as{' '}
                    <code>AGENT_TRUSTED_PUBKEY</code> on the agent and restart it, every authenticated
                    call to this agent will fail.
                  </AlertDescription>
                </Alert>
              )}
              {rotated && (
                <Alert variant="success">
                  <AlertDescription>
                    Keypair rotated. Set this new key as <code>AGENT_TRUSTED_PUBKEY</code> on the agent
                    and restart it.
                  </AlertDescription>
                </Alert>
              )}
            </>
          ) : (
            <DialogDescription className="px-0">
              No keypair is stored for this host yet.
            </DialogDescription>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="neutral" onClick={confirmingRotate ? () => setConfirmingRotate(false) : onClose}>
            {confirmingRotate ? 'Cancel' : 'Close'}
          </Button>
          {publicJwkJson && !rotated && (
            <Button
              variant={confirmingRotate ? 'destructive' : 'ghost'}
              onClick={handleRotate}
            >
              {isRotating && <Spinner className="size-4" />}
              {confirmingRotate ? 'Confirm rotation' : 'Rotate keypair'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
