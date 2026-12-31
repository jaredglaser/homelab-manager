import { useEffect, useRef, useState } from 'react'
import { useNavigate, useBlocker } from '@tanstack/react-router'
import { FormProvider, useForm, useFormState } from 'react-hook-form'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { RoleGate } from '@/components/ui/role-gate'
import { Settings2 } from 'lucide-react'
import { useStackStatusContext } from '@/components/stacks/stacks-context'
import { useToast } from '@/hooks/toastAtom'
import { useKeyboardAttribute } from '@/hooks/useKeyboardAttribute'
import { cn } from '@/lib/utils/cn'
import { useCanWrite, useSession } from '@/hooks/useAuth'
import { deployToastGate, formatDeployOutcome } from '@/lib/stacks/deploy-outcome-toast'
import {
  getDeployHistory,
  getStackDetail,
  triggerDeploy,
  deleteStack,
  updateStackSettings,
  listManagedHostNames,
  resumeDeploy,
  rejectDeploy,
  scanDrift,
  checkImageUpdates,
} from '@/data/stacks/functions'
import ComposeEditorLoader from '@/components/stacks/ComposeEditorLoader'
import SignInAgainDialog from '@/components/auth/SignInAgainDialog'
import { useReloadForOtherUser } from '@/components/stacks/useReloadForOtherUser'
import { Spinner } from '@/components/ui/spinner'
import VariablesPanel from '@/components/stacks/VariablesPanel'
import DeployHistoryList from '@/components/stacks/DeployHistoryList'
import StackContainersPanel from '@/components/stacks/StackContainersPanel'
import StackActionBar, { type ActiveDeployInfo } from '@/components/stacks/StackActionBar'
import DeleteStackDialog from '@/components/stacks/DeleteStackDialog'
import StackSettingsDialog from '@/components/stacks/StackSettingsDialog'
import StackDriftWarning from '@/components/stacks/StackDriftWarning'
import { NoticeToggle } from '@/components/ui/minimizable-notice'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { STACKS_QUERY_KEY, DEPLOY_HISTORY_QUERY_KEY, STACK_DRIFT_QUERY_KEY, IMAGE_UPDATE_INFO_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { isStacksRepositoryMissing, serverFnErrorMessage, STACK_DELETE_FAILED_MESSAGE, STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy'
import { muxConnection } from '@/lib/mux/mux-connection'
import type { StackDetail, StackDeployRecord } from '@/types/stacks'
import type { ImageUpdateSummary } from '@/types/image-updates'
import type { StackFormValues } from '@/components/stacks/stack-form'

type Panel = 'compose' | 'secrets' | 'containers' | 'deploys'

export const SECRETS_DENIED_COPY = "Your role cannot see this stack's secrets. Ask an operator or admin."

// The server rejects every deploy while such a row exists, so the buttons follow it.
function findActiveDeploy(records: StackDeployRecord[] | undefined, host: string): ActiveDeployInfo | null {
  for (const r of records ?? []) {
    if (r.host !== host) continue
    if (r.status === 'pending' || r.status === 'in_progress') return { status: r.status, action: r.action }
  }
  return null
}

type DeployMutationParams = { action: 'deploy' | 'teardown' | 'update'; forceRecreate?: boolean }

function getConfirmCopy({ action, forceRecreate }: DeployMutationParams, { name, host }: StackDetail) {
  if (action === 'teardown') {
    return {
      title: `Tear down ${name}?`,
      description: `This stops and removes the containers of this stack on ${host}. The compose file, the secrets and named volumes stay. Deploy brings the stack back.`,
      confirmLabel: 'Teardown',
    }
  }
  if (forceRecreate) {
    return {
      title: 'Recreate with unsaved changes?',
      description: "Your unsaved edits aren't saved yet, so this recreates all containers from the last saved compose and secrets. Save them first to include your changes.",
      confirmLabel: 'Recreate anyway',
    }
  }
  if (action === 'update') {
    return {
      title: 'Update images with unsaved changes?',
      description: "Your unsaved edits aren't saved yet, so this update uses the last saved compose and secrets. Save them first to include your changes.",
      confirmLabel: 'Update anyway',
    }
  }
  return {
    title: 'Deploy with unsaved changes?',
    description: "Your unsaved edits aren't saved yet, so this deploy uses the last saved compose and secrets. Save them first to include your changes.",
    confirmLabel: 'Deploy anyway',
  }
}

interface StackEditorFormProps {
  stackName: string
  detail: StackDetail
}

function TabDirtyDot() {
  return (
    <span
      aria-label="unsaved changes"
      className="ml-1.5 inline-block size-1.5 rounded-full bg-primary align-middle"
    />
  )
}

/** How long a stale-verdict confirmation stays valid for the confirming click. */
const SKIP_UPDATE_CHECK_TTL_MS = 30_000

/** Unsaved changes belong to the user who made them, so a different user gets the saved version from a new page load. */
export default function StackEditorForm(props: Readonly<StackEditorFormProps>) {
  const reloading = useReloadForOtherUser()
  if (reloading) {
    return (
      <div className="flex items-center gap-2 text-sm opacity-70 py-8">
        <Spinner className="size-4" />
        <span>Loading {props.stackName}...</span>
      </div>
    )
  }
  return <StackEditor {...props} />
}

/**
 * Loaded stack editor. Owns the single react-hook-form instance backing the
 * compose draft and secret values; it is mounted with `key={stackName}` by the
 * route so switching stacks starts a clean form. A tab dot marks per-tab unsaved
 * state and `useBlocker` warns before navigation that would drop in-memory edits.
 */
function StackEditor({ stackName, detail }: Readonly<StackEditorFormProps>) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { statusMap, deployVersion } = useStackStatusContext()
  const { showToast } = useToast()
  useKeyboardAttribute()

  const [panel, setPanel] = useState<Panel>('compose')
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false)
  const [pendingConfirmAction, setPendingConfirmAction] = useState<DeployMutationParams | null>(null)
  // Set (with a timestamp) when a pre-update check finds the verdict moved; the
  // confirming click consumes it to dispatch instead of re-running the check.
  // Timestamped so an abandoned confirmation cannot silently dispatch a much
  // later update against data the user never confirmed.
  const skipUpdateCheckRef = useRef<number | null>(null)

  const form = useForm<StackFormValues>({
    defaultValues: { compose: detail.composeContent, secrets: {} },
  })
  // Derive dirtiness from dirtyFields (the same signal that drives the tab dots
  // and the compose "Unsaved changes" label), not RHF's top-level isDirty: with
  // a Controller-bound field the two can disagree, and the guards must always
  // match what the user sees.
  const { dirtyFields } = useFormState({ control: form.control })
  const composeDirty = !!dirtyFields.compose
  const secretsDirty = Object.values(dirtyFields.secrets ?? {}).some(Boolean)
  const anyDirty = composeDirty || secretsDirty

  // Adopt a new saved compose (background refetch, or an external edit) only when
  // the user hasn't diverged, so an in-progress draft is never overwritten.
  useEffect(() => {
    if (!form.getFieldState('compose').isDirty) {
      form.resetField('compose', { defaultValue: detail.composeContent })
    }
  }, [detail.composeContent, form])

  // Leave-guard. `useBlocker` intercepts router navigation; the beforeunload hook
  // covers browser refresh/close. Delete flips `bypassRef` so removing the stack
  // (which discards edits by design) isn't gated by the prompt.
  const isDirtyRef = useRef(anyDirty)
  useEffect(() => { isDirtyRef.current = anyDirty }, [anyDirty])
  const bypassRef = useRef(false)
  const blocker = useBlocker({
    shouldBlockFn: () => !bypassRef.current && isDirtyRef.current,
    enableBeforeUnload: () => isDirtyRef.current,
    withResolver: true,
  })

  const canWrite = useCanWrite()
  // The move to the sign-in page is held back while the dialog asks for a sign-in. Other dialogs are hidden meanwhile, because only one may be open.
  const session = useSession()
  const blockedByEndedSignIn = blocker.status === 'blocked' && blocker.next.pathname === '/login'
  const signedInAgain = blockedByEndedSignIn && session.status === 'signed-in'
  useEffect(() => {
    if (!signedInAgain) return
    // Cancels the blocked move to the sign-in page, because the user is signed in and can save here.
    blocker.reset()
    muxConnection.reconnectNow()
  }, [signedInAgain, blocker])

  const { data: history, isLoading: historyLoading } = useQuery({
    queryKey: [...DEPLOY_HISTORY_QUERY_KEY, stackName],
    queryFn: () => getDeployHistory({ data: { stackName, limit: 100 } }),
  })

  const { data: availableHosts = [] } = useQuery({
    queryKey: ['managed-host-names'],
    queryFn: () => listManagedHostNames(),
    enabled: settingsDialogOpen,
  })

  const { data: driftReport } = useQuery({
    queryKey: STACK_DRIFT_QUERY_KEY,
    queryFn: () => scanDrift(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    enabled: canWrite,
  })

  // Invalidate deploy history when a deploy completes
  useEffect(() => {
    if (deployVersion === 0) return;
    queryClient.invalidateQueries({ queryKey: [...DEPLOY_HISTORY_QUERY_KEY, stackName] });
  }, [deployVersion, stackName, queryClient]);

  // Names come straight from StackDetail (server derives them from the same
  // compose-variable regex); no need to re-parse the compose content here.
  const composeVars = detail.variableNames

  const statusKey = `${detail.host}/${detail.name}`
  const containers = statusMap.get(statusKey)?.containers ?? []
  const activeDeploy = findActiveDeploy(history, detail.host)
  const scannedDrift = canWrite
    ? driftReport?.items.find((item) => item.host === detail.host && item.stack === detail.name)
    : undefined
  // This page only opens for a stack in the repo, so `untracked` comes from a scan made before the stack was added or moved to this host.
  const driftItem = scannedDrift?.kind === 'untracked' ? undefined : scannedDrift

  function invalidateDeployAndStacks() {
    queryClient.invalidateQueries({ queryKey: [...DEPLOY_HISTORY_QUERY_KEY, stackName] })
    queryClient.invalidateQueries({ queryKey: STACKS_QUERY_KEY })
    queryClient.invalidateQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
  }

  /** Reads the stack for its refusal alone: the server throws when the repository is missing. */
  async function requireRepository(): Promise<void> {
    await getStackDetail({ data: { stackName } })
  }

  const deployMutation = useMutation({
    mutationFn: ({ action, forceRecreate }: DeployMutationParams) =>
      triggerDeploy({ data: { stack: stackName, host: detail.host, action, forceRecreate: action === 'deploy' ? (forceRecreate ?? false) : undefined } }),
    onSuccess: (data, { action }) => {
      const outcome = formatDeployOutcome({
        host: detail.host,
        stack: stackName,
        action,
        status: data.status,
        trigger: 'ui',
        message: data.logs,
      })
      // For updates the server replies in_progress right away and the deploy
      // finishes later, so the success/failure toast comes from the stream
      // terminal frame for this deployId, not from this response. The gate is
      // one claim per deployId, so claiming here would silence that later stream
      // toast. Claim only when this response itself produces a toast.
      // 'queued' is unreachable here: only git_push triggers queue, and a
      // blocked ui/manual_rollback trigger fails immediately instead.
      if (outcome && deployToastGate.shouldToast(data.deployId)) {
        showToast(outcome.message, outcome.severity)
      }
      invalidateDeployAndStacks()
    },
    onError: (err) => {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    },
  })
  const isDeploying = deployMutation.isPending || activeDeploy !== null

  // The gate aborts the update when the check fails (no deploy row) and asks
  // for a confirming second click when the verdict differs from what the panel
  // showed; the ref routes that confirming click straight to dispatch.
  const updateCheckMutation = useMutation({
    mutationFn: async () => {
      await requireRepository()
      return await checkImageUpdates({ data: { stack: stackName, host: detail.host } })
    },
    onSuccess: (result) => {
      if (result.failed > 0) {
        showToast(`Couldn't verify the latest version for ${result.failed} image${result.failed === 1 ? '' : 's'}; the update was not started. Try again in a moment.`, 'error')
        return
      }
      const previous = queryClient.getQueryData<ImageUpdateSummary[]>([...IMAGE_UPDATE_INFO_QUERY_KEY, detail.host, stackName])
      const stale = previous !== undefined && result.summaries.some((fresh) => {
        const old = previous.find((summary) => summary.image === fresh.image)
        return old !== undefined && (old.updateAvailable !== fresh.updateAvailable || old.latestMatchingTag !== fresh.latestMatchingTag)
      })
      if (stale) {
        skipUpdateCheckRef.current = Date.now()
        void queryClient.invalidateQueries({ queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY, detail.host, stackName] })
        showToast('Image update targets changed since the last check. The panel now shows fresh data; click Update images again to confirm.', 'info')
        return
      }
      deployMutation.mutate({ action: 'update' })
    },
    onError: (err) => {
      if (isStacksRepositoryMissing(err)) showToast(STACKS_ACTION_REFUSED_MESSAGE, 'error')
      else showToast(`Update check failed: ${err instanceof Error ? err.message : String(err)}. The update was not started.`, 'error')
    },
  })

  // The confirming click after a stale verdict re-enters here; a fresh stamp
  // routes it straight to dispatch so the check does not run a second time.
  // An expired stamp falls through to a fresh check.
  function runUpdateCheckGate() {
    if (updateCheckMutation.isPending) return
    const skipAt = skipUpdateCheckRef.current
    skipUpdateCheckRef.current = null
    if (skipAt !== null && Date.now() - skipAt < SKIP_UPDATE_CHECK_TTL_MS) {
      deployMutation.mutate({ action: 'update' })
      return
    }
    updateCheckMutation.mutate()
  }

  // Deploy, update, and recreate all use the git-committed compose and the saved
  // secrets, so unsaved editor edits would silently ship the previous version.
  function triggerDeployOrUpdate(action: 'deploy' | 'update', forceRecreate?: boolean) {
    if (isDeploying) return
    // A deploy/recreate/teardown replaces the world a stale-verdict confirmation
    // described, so the confirmation no longer counts.
    if (action !== 'update') skipUpdateCheckRef.current = null
    // Read dirtiness live at click time (same per-field signal as the compose
    // "Unsaved changes" label and the tab dots) so the guard never lags a render
    // or disagrees with what the user sees.
    const composeDirtyNow = form.getFieldState('compose').isDirty
    const secretsDirtyNow = Object.values(form.formState.dirtyFields.secrets ?? {}).some(Boolean)
    if (composeDirtyNow || secretsDirtyNow) {
      setPendingConfirmAction({ action, forceRecreate })
      return
    }
    if (action === 'update') {
      runUpdateCheckGate()
      return
    }
    deployMutation.mutate({ action, forceRecreate })
  }

  function handleDeploy() {
    triggerDeployOrUpdate('deploy')
  }

  function handleUpdate() {
    triggerDeployOrUpdate('update')
  }

  function handleRecreate() {
    triggerDeployOrUpdate('deploy', true)
  }

  function confirmPendingAction() {
    if (pendingConfirmAction && !isDeploying) {
      if (pendingConfirmAction.action === 'update') {
        runUpdateCheckGate()
      } else {
        skipUpdateCheckRef.current = null
        deployMutation.mutate(pendingConfirmAction)
      }
    }
    setPendingConfirmAction(null)
  }

  const confirmDialogCopy = getConfirmCopy(pendingConfirmAction ?? { action: 'deploy' }, detail)

  const deleteMutation = useMutation({
    mutationFn: (teardown: boolean) =>
      deleteStack({ data: { stackName, teardown } }),
    // The stream outcome toast in useStackStatus covers this: deleteStack awaits the
    // full teardown, so its terminal NOTIFY beats this response.
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: STACKS_QUERY_KEY })
      queryClient.invalidateQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
    },
    onError: (err) => {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    },
  })

  // The delete itself is not awaited, so a refusal has to come before the page and its unsaved text are gone.
  const deleteCheckMutation = useMutation({
    mutationFn: requireRepository,
    onSuccess: (_result, teardown: boolean) => { startDelete(teardown) },
    onError: (err) => {
      setDeleteDialogOpen(false)
      showToast(
        isStacksRepositoryMissing(err) ? STACKS_ACTION_REFUSED_MESSAGE : serverFnErrorMessage(err, STACK_DELETE_FAILED_MESSAGE),
        'error',
      )
    },
  })

  function startDelete(teardown: boolean) {
    // Navigate away without awaiting the mutation, and bypass the unsaved-changes
    // guard: deleting the stack intentionally discards in-progress edits.
    bypassRef.current = true
    deleteMutation.mutate(teardown)
    setDeleteDialogOpen(false)
    navigate({ to: '/stacks' })
  }

  const approveMutation = useMutation({
    mutationFn: (deployId: number) => resumeDeploy({ data: { deployId } }),
    onSuccess: (data) => {
      const outcome = formatDeployOutcome({
        host: detail.host,
        stack: stackName,
        action: 'deploy',
        status: data.status,
        trigger: 'ui',
        message: data.logs,
      })
      // No pre-claim: claiming in onMutate and releasing on a non-toast response
      // erases a terminal stream frame that arrived during the await, losing the toast.
      if (outcome && deployToastGate.shouldToast(data.deployId)) {
        showToast(outcome.message, outcome.severity)
      }
      invalidateDeployAndStacks()
    },
    onError: (err) => {
      showToast(err instanceof Error ? err.message : String(err), 'error')
      queryClient.invalidateQueries({ queryKey: [...DEPLOY_HISTORY_QUERY_KEY, stackName] })
    },
  })

  const rejectMutation = useMutation({
    mutationFn: (deployId: number) => rejectDeploy({ data: { deployId } }),
    // Claim before the stream "Manually rejected" outcome for the same deployId can arrive.
    onMutate: (deployId: number) => {
      deployToastGate.claim(deployId)
    },
    onSuccess: () => {
      showToast(`Deploy rejected for ${detail.host}/${stackName}`, 'success')
      invalidateDeployAndStacks()
    },
    onError: (err, deployId) => {
      deployToastGate.release(deployId)
      showToast(err instanceof Error ? err.message : String(err), 'error')
      queryClient.invalidateQueries({ queryKey: [...DEPLOY_HISTORY_QUERY_KEY, stackName] })
    },
  })

  const settingsMutation = useMutation({
    mutationFn: ({ newHost, autoDeploy }: { newHost: string; autoDeploy: boolean }) =>
      updateStackSettings({ data: { stackName, host: newHost, autoDeploy } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['stack-detail', stackName] })
      queryClient.invalidateQueries({ queryKey: STACKS_QUERY_KEY })
      queryClient.invalidateQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
      setSettingsDialogOpen(false)
      showToast('Stack settings updated', 'success')
    },
    onError: (err) => {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    },
  })

  return (
    <FormProvider {...form}>
      <div
        data-stack-page
        className="flex h-full flex-col sideways:grid sideways:grid-cols-[minmax(0,1fr)_auto_auto_auto] sideways:grid-rows-[auto_auto_minmax(0,1fr)] sideways:gap-x-2"
      >
        <StackDriftWarning
          stackId={statusKey}
          item={driftItem}
          header={
            <div className="flex items-center justify-between gap-3 pb-3 phone:pb-1 sideways:contents typing:hidden">
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 sideways:col-start-1 sideways:row-start-1 typing:hidden">
                <h2 className="text-xl truncate sideways:text-base">{stackName}</h2>
                <div className="flex min-w-0 items-center gap-3 text-xs opacity-50 sideways:hidden">
                  <span className="truncate">{detail.host}</span>
                  <span>&middot;</span>
                  <span className="whitespace-nowrap">
                    {detail.deployMode === 'auto' ? 'Auto Deploy' : 'Manual Deploy'}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1 sideways:col-start-3 sideways:row-start-1 typing:hidden">
                <NoticeToggle />
                <Button
                  requires="write"
                  tooltip="Stack settings"
                  variant="ghost"
                  size="icon-sm"
                  className="text-foreground"
                  onClick={() => setSettingsDialogOpen(true)}
                  aria-label="stack settings"
                >
                  <Settings2 size={16} />
                </Button>
              </div>
            </div>
          }
        />

        {/* Tab bar */}
        <div className="border-b border-border sideways:col-start-2 sideways:row-start-1 sideways:border-0 typing:hidden">
          <Tabs className="max-sm:overflow-x-auto" value={panel} onValueChange={(value) => setPanel(value as Panel)}>
            <TabsList className="max-sm:*:ring-inset">
              <TabsTrigger value="compose" className="py-2 max-sm:px-1.5 sideways:px-1.5">
                Compose{composeDirty && <TabDirtyDot />}
              </TabsTrigger>
              <RoleGate requires="write" deniedReason={SECRETS_DENIED_COPY}>
                {(blocked) => (
                  <TabsTrigger value="secrets" className="py-2 max-sm:px-1.5 sideways:px-1.5" disabled={blocked}>
                    Secrets{secretsDirty && <TabDirtyDot />}
                  </TabsTrigger>
                )}
              </RoleGate>
              <TabsTrigger value="containers" className="py-2 max-sm:px-1.5 sideways:px-1.5">Containers</TabsTrigger>
              <TabsTrigger value="deploys" className="py-2 max-sm:px-1.5 sideways:px-1.5">Deploys</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {/* Tab content, scrollable */}
        <div className="min-h-0 flex-1 overflow-y-auto themed-scrollbar sideways:col-span-full sideways:row-start-3">
          <div className={cn('flex flex-col gap-4 py-4 phone:py-2 sideways:py-1 typing:py-1', panel === 'compose' && 'h-full')}>
            {panel === 'compose' && (
              <ComposeEditorLoader stackName={stackName} />
            )}
            {panel === 'secrets' && (
              <VariablesPanel stackName={stackName} composeVariables={composeVars} envNames={detail.envNames} />
            )}
            {panel === 'containers' && (
              <StackContainersPanel
                containers={containers}
                stackName={stackName}
                host={detail.host}
                onRecreate={handleRecreate}
                isDeploying={isDeploying}
              />
            )}
            {panel === 'deploys' && (
              <DeployHistoryList
                records={history ?? []}
                isLoading={historyLoading}
                stackName={stackName}
                host={detail.host}
                onRollbackComplete={(result) => {
                  const outcome = formatDeployOutcome({
                    host: detail.host,
                    stack: stackName,
                    action: 'deploy',
                    status: result.status,
                    trigger: 'manual_rollback',
                    message: result.logs,
                  })
                  if (outcome && deployToastGate.shouldToast(result.deployId)) {
                    showToast(outcome.message, outcome.severity)
                  }
                  queryClient.invalidateQueries({ queryKey: [...DEPLOY_HISTORY_QUERY_KEY, stackName] })
                  queryClient.invalidateQueries({ queryKey: STACKS_QUERY_KEY })
                  queryClient.invalidateQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
                }}
                onRollbackError={(err) => {
                  showToast(err.message, 'error')
                }}
                onApprove={(deployId) => approveMutation.mutate(deployId)}
                onReject={(deployId) => rejectMutation.mutate(deployId)}
                isApproving={approveMutation.isPending}
                isRejecting={rejectMutation.isPending}
              />
            )}
          </div>
        </div>

        {/* Sticky Action Bar */}
        <div className="shrink-0 border-t border-border bg-background py-3 sm:px-1 phone:pt-2 phone:pb-0 sideways:col-start-4 sideways:row-start-1 sideways:self-center sideways:border-0 sideways:p-0 typing:hidden">
          <StackActionBar
            onDeploy={handleDeploy}
            onUpdate={handleUpdate}
            onTeardown={() => setPendingConfirmAction({ action: 'teardown' })}
            onDelete={() => setDeleteDialogOpen(true)}
            isDeploying={deployMutation.isPending}
            activeDeploy={activeDeploy}
          />
        </div>

        {/* Dialogs */}
        <StackSettingsDialog
          open={settingsDialogOpen}
          hidden={blockedByEndedSignIn}
          currentHost={detail.host}
          currentAutoDeploy={detail.deployMode === 'auto'}
          availableHosts={availableHosts.length > 0 ? availableHosts : [detail.host]}
          isLoading={settingsMutation.isPending}
          onSave={(newHost, autoDeploy) => settingsMutation.mutate({ newHost, autoDeploy })}
          onClose={() => setSettingsDialogOpen(false)}
        />
        <DeleteStackDialog
          open={deleteDialogOpen && !blockedByEndedSignIn}
          onClose={() => setDeleteDialogOpen(false)}
          onConfirm={(teardown) => deleteCheckMutation.mutate(teardown)}
          stackName={stackName}
          isLoading={deleteCheckMutation.isPending || deleteMutation.isPending}
        />
        <ConfirmDialog
          open={blocker.status === 'blocked' && !blockedByEndedSignIn}
          title="Unsaved changes"
          description="You have unsaved changes that will be lost if you leave. Save them first, or discard to continue."
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          busy={false}
          onConfirm={() => { if (blocker.status === 'blocked') blocker.proceed() }}
          onClose={() => { if (blocker.status === 'blocked') blocker.reset() }}
        />
        <SignInAgainDialog
          open={blockedByEndedSignIn && !signedInAgain}
          onDiscard={() => { if (blocker.status === 'blocked') blocker.proceed() }}
        />
        <ConfirmDialog
          open={pendingConfirmAction !== null && !blockedByEndedSignIn}
          title={confirmDialogCopy.title}
          description={confirmDialogCopy.description}
          confirmLabel={confirmDialogCopy.confirmLabel}
          busy={false}
          onConfirm={confirmPendingAction}
          onClose={() => {
            setPendingConfirmAction(null)
            skipUpdateCheckRef.current = null
          }}
        />
      </div>
    </FormProvider>
  )
}
