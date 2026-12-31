import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from '@/components/ui/dialog'
import { Field, useFocusRefusedField } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, EMPTY_CELL } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { HelpCircle, Trash2 } from 'lucide-react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { listUsers, listSessions, revokeSession, revokeAllUserSessions, getRoleMapping } from '@/data/auth.functions'
import { listGitTokens, createGitToken, revokeGitToken } from '@/data/git-tokens.functions'
import { createGitTokenSchema } from '@/data/git-tokens.schemas'
import { serverFailureCopy, type ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { Spinner } from '@/components/ui/spinner';
import CopyButton from '@/components/settings/CopyButton'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

function RoleMappingPanel() {
  const { data: roleMapping } = useQuery({
    queryKey: ['role-mapping'],
    queryFn: () => getRoleMapping(),
  })

  const roleMappings: { role: string; group: string }[] = [
    { role: 'Admin', group: roleMapping?.admin ?? 'homelab-admins' },
    { role: 'Operator', group: roleMapping?.operator ?? 'homelab-operators' },
    { role: 'Viewer', group: roleMapping?.viewer ?? 'homelab-viewers' },
  ]

  const tooltipContent = (
    <div className="flex flex-col gap-1 max-w-xs text-sm">
      <span>Roles are managed in your OIDC provider.</span>
      <span>Configure groups in your provider and assign users to them.</span>
      {/* TODO: Link to documentation with PocketID setup screenshots */}
      <span>Role changes take effect on next login, or immediately via session revocation.</span>
    </div>
  )

  return (
    <div>
      <div className="flex items-center gap-1 mb-2">
        <p className="text-sm font-medium">Role Mappings</p>
        <Tooltip>
          <TooltipTrigger
            render={<Button variant="ghost" size="icon-sm" className="text-foreground" aria-label="Role mapping info" />}
          >
            <HelpCircle size={16} />
          </TooltipTrigger>
          <TooltipContent>{tooltipContent}</TooltipContent>
        </Tooltip>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Role</TableHead>
            <TableHead>OIDC Group</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {roleMappings.map(({ role, group }) => (
            <TableRow key={role}>
              <TableCell>{role}</TableCell>
              <TableCell className="font-mono">{group}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function UsersTable() {
  const { data: users = [], isLoading, isError, error } = useQuery({
    queryKey: ['auth-users'],
    queryFn: () => listUsers(),
  })

  return (
    <div>
      <p className="text-sm font-medium mb-2">Users</p>
      {isError ? (
        <Alert variant="error" className="mb-2">
          <AlertDescription>Failed to load users: {error instanceof Error ? error.message : 'Unknown error'}</AlertDescription>
        </Alert>
      ) : null}
      {isLoading ? (
        <div className="flex items-center gap-2 py-2">
          <Spinner className="size-4" />
          <p className="text-sm text-muted-foreground">Loading users…</p>
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Last Login</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4}>
                  <p className="text-sm text-muted-foreground">No users found.</p>
                </TableCell>
              </TableRow>
            ) : (
              users.map((user) => (
                <TableRow key={user.id}>
                  <TableCell>{user.name ?? EMPTY_CELL}</TableCell>
                  <TableCell>{user.email}</TableCell>
                  <TableCell>{user.role}</TableCell>
                  <TableCell>{formatDate(user.lastLogin)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      )}
    </div>
  )
}

function SessionsTable() {
  const queryClient = useQueryClient()

  const { data: sessions = [], isLoading, isError, error } = useQuery({
    queryKey: ['auth-sessions'],
    queryFn: () => listSessions(),
  })

  const revokeMutation = useMutation({
    mutationFn: (sessionId: string) => revokeSession({ data: { sessionId } }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['auth-sessions'] }) },
  })

  const revokeAllMutation = useMutation({
    mutationFn: (userId: number) => revokeAllUserSessions({ data: { userId } }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['auth-sessions'] }) },
  })

  // Group sessions by userId to support "Revoke All" per user
  const userIds = [...new Set(sessions.map((s) => s.userId))].sort((a, b) => a - b)

  return (
    <div>
      <p className="text-sm font-medium mb-2">Active Sessions</p>
      <Alert variant="info" className="mb-2">
        <AlertDescription>
          Role changes in your OIDC provider take effect on next login. To apply immediately, revoke the user&apos;s sessions.
        </AlertDescription>
      </Alert>
      {isError ? (
        <Alert variant="error" className="mb-2">
          <AlertDescription>Failed to load sessions: {error instanceof Error ? error.message : 'Unknown error'}</AlertDescription>
        </Alert>
      ) : null}
      {isLoading ? (
        <div className="flex items-center gap-2 py-2">
          <Spinner className="size-4" />
          <p className="text-sm text-muted-foreground">Loading sessions…</p>
        </div>
      ) : sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground py-2">No active sessions.</p>
      ) : (
        userIds.map((userId) => {
          const userSessions = sessions.filter((s) => s.userId === userId)
          const firstSession = userSessions[0]
          const displayName = firstSession ? (firstSession.userName ?? firstSession.userEmail) : String(userId)

          return (
            <div key={userId} className="mb-4">
              <div className="flex items-center justify-between mb-1">
                <p className="text-sm font-semibold">{displayName}</p>
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive border-destructive/50 hover:border-destructive hover:bg-destructive/5"
                  disabled={revokeAllMutation.isPending}
                  onClick={() => revokeAllMutation.mutate(userId)}
                  aria-label={`Revoke all sessions for ${displayName}`}
                >
                  Revoke All Sessions
                </Button>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead>IP Address</TableHead>
                    <TableHead>User Agent</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Expires</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {userSessions.map((session) => (
                    <TableRow key={session.id}>
                      <TableCell>
                        <div>{session.userName ?? EMPTY_CELL}</div>
                        <div className="text-xs text-muted-foreground">{session.userEmail}</div>
                      </TableCell>
                      <TableCell>{session.ipAddress ?? EMPTY_CELL}</TableCell>
                      <TableCell>
                        <Tooltip>
                          <TooltipTrigger render={<span />}>{truncate(session.userAgent ?? '', 50)}</TooltipTrigger>
                          <TooltipContent>{session.userAgent ?? ''}</TooltipContent>
                        </Tooltip>
                      </TableCell>
                      <TableCell>{formatDate(session.createdAt)}</TableCell>
                      <TableCell>{formatDate(session.expiresAt)}</TableCell>
                      <TableCell>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                className="text-destructive"
                                disabled={revokeMutation.isPending}
                                onClick={() => revokeMutation.mutate(session.id)}
                                aria-label="Revoke session"
                              />
                            }
                          >
                            <Trash2 size={14} />
                          </TooltipTrigger>
                          <TooltipContent>Revoke session</TooltipContent>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )
        })
      )}
    </div>
  )
}

interface GenerateTokenDialogProps {
  open: boolean
  onClose: () => void
  /** Settles with the server's refusal, or null once the token exists. */
  onGenerate: (label: string) => Promise<ServerFailureCopy | null>
  isGenerating: boolean
  newToken: string | null
}

const generateTokenFormSchema = z.object({ label: z.string().trim().pipe(createGitTokenSchema.shape.label) })
type GenerateTokenFormValues = z.infer<typeof generateTokenFormSchema>

export function GenerateTokenDialog({ open, onClose, onGenerate, isGenerating, newToken }: GenerateTokenDialogProps) {
  const form = useForm<GenerateTokenFormValues>({
    mode: 'onTouched',
    defaultValues: { label: '' },
    resolver: zodResolver(generateTokenFormSchema),
  })
  const { errors, isSubmitting } = form.formState
  const busy = isGenerating || isSubmitting
  useFocusRefusedField(form, busy)

  const handleGenerate = form.handleSubmit(async ({ label }) => {
    if (busy) return
    const refusal = await onGenerate(label)
    if (refusal) form.setError(refusal.field === 'label' ? 'label' : 'root.server', { type: 'server', message: refusal.message })
  })

  function handleClose() {
    form.reset({ label: '' })
    onClose()
  }

  return (
    <Dialog
      open={open}
      busy={busy}
      onOpenChange={(isOpen, details) => {
        if (isOpen) return
        // The server never shows this token again, so only Done may close the dialog.
        if (newToken) details.cancel()
        else handleClose()
      }}
    >
      <DialogContent>
        <DialogTitle>Generate Git Token</DialogTitle>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void handleGenerate(event) }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            {newToken ? (
              <>
                <Alert variant="warning">
                  <AlertDescription>Copy this token now. It will not be shown again.</AlertDescription>
                </Alert>
                <div className="p-3 rounded bg-level1 flex items-start justify-between gap-2">
                  <p className="text-sm font-mono break-all">{newToken}</p>
                  <CopyButton text={newToken} label="token" />
                </div>
              </>
            ) : (
              <>
                <DialogDescription className="px-0">Enter a label to identify this token.</DialogDescription>
                {errors.root?.server && (
                  <Alert variant="error">
                    <AlertDescription>{errors.root.server.message}</AlertDescription>
                  </Alert>
                )}
                <Field id="git-token-label" label="Label" error={errors.label?.message}>
                  {(control) => (
                    <Input {...control} disabled={busy} aria-label="Token label" {...form.register('label')} />
                  )}
                </Field>
              </>
            )}
          </DialogBody>
          <DialogFooter>
            {newToken ? (
              <Button variant="ghost" onClick={handleClose}>Done</Button>
            ) : (
              <>
                <Button variant="ghost" className="shrink-0" onClick={handleClose}>Cancel</Button>
                <Button type="submit" className="shrink-0">
                  {busy ? <Spinner className="size-4" /> : 'Generate'}
                </Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Git-token management section: generation, listing, and revocation.
 * Admins see every user's tokens. Operators see only their own. The server
 * functions scope the data by the caller's role.
 */
export function GitTokensSection() {
  const queryClient = useQueryClient()
  const [generateDialogOpen, setGenerateDialogOpen] = useState(false)
  const [newToken, setNewToken] = useState<string | null>(null)
  const [pendingRevoke, setPendingRevoke] = useState<{ id: number; label: string } | null>(null)

  const { data: tokens = [], isLoading, isError, error } = useQuery({
    queryKey: ['git-tokens'],
    queryFn: () => listGitTokens(),
  })

  const generateMutation = useMutation({
    mutationFn: (label: string) => createGitToken({ data: { label } }),
    onSuccess: (result) => {
      setNewToken(result.token)
      void queryClient.invalidateQueries({ queryKey: ['git-tokens'] })
    },
  })

  const revokeMutation = useMutation({
    mutationFn: (tokenId: number) => revokeGitToken({ data: { tokenId } }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['git-tokens'] }) },
  })

  function handleDialogClose() {
    setGenerateDialogOpen(false)
    setNewToken(null)
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <p className="text-sm font-medium">Git Tokens</p>
        <Button size="sm" variant="outline" onClick={() => setGenerateDialogOpen(true)}>
          Generate Token
        </Button>
      </div>
      {isError ? (
        <Alert variant="error" className="mb-2">
          <AlertDescription>Failed to load tokens: {error instanceof Error ? error.message : 'Unknown error'}</AlertDescription>
        </Alert>
      ) : null}
      {isLoading ? (
        <div className="flex items-center gap-2 py-2">
          <Spinner className="size-4" />
          <p className="text-sm text-muted-foreground">Loading tokens…</p>
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>User</TableHead>
              <TableHead>Label</TableHead>
              <TableHead>Last Used</TableHead>
              <TableHead>Created</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <p className="text-sm text-muted-foreground">No tokens.</p>
                </TableCell>
              </TableRow>
            ) : (
              tokens.map((token) => (
                <TableRow key={token.id}>
                  <TableCell>{token.userName ?? token.userEmail}</TableCell>
                  <TableCell>{token.label}</TableCell>
                  <TableCell>{token.lastUsedAt ? formatDate(token.lastUsedAt) : EMPTY_CELL}</TableCell>
                  <TableCell>{formatDate(token.createdAt)}</TableCell>
                  <TableCell>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="text-destructive"
                            disabled={revokeMutation.isPending}
                            onClick={() => setPendingRevoke({ id: token.id, label: token.label })}
                            aria-label="Revoke token"
                          />
                        }
                      >
                        <Trash2 size={14} />
                      </TooltipTrigger>
                      <TooltipContent>Revoke token</TooltipContent>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      )}

      <GenerateTokenDialog
        open={generateDialogOpen}
        onClose={handleDialogClose}
        onGenerate={(label) => generateMutation.mutateAsync(label).then(
          () => null,
          (err: unknown) => serverFailureCopy(err, { labels: { label: 'Label' }, fallback: 'The token could not be generated. Try again.' }),
        )}
        isGenerating={generateMutation.isPending}
        newToken={newToken}
      />
      <ConfirmDialog
        open={pendingRevoke !== null}
        onClose={() => setPendingRevoke(null)}
        onConfirm={() => {
          if (pendingRevoke) revokeMutation.mutate(pendingRevoke.id)
          setPendingRevoke(null)
        }}
        title="Revoke token"
        description={`Revoke "${pendingRevoke?.label ?? ''}"? Applications using it will lose access. This cannot be undone.`}
        confirmLabel="Revoke"
        busy={false}
      />
    </div>
  )
}

/**
 * Admin-only card for managing OIDC role mappings, users, sessions, and git tokens.
 */
export function AuthManagementCard() {
  return (
    <div className="p-4 bg-card rounded-lg border border-border">
      <h6 className="text-xl font-medium mb-4">Auth Management</h6>
      <div className="flex flex-col gap-6">
        <RoleMappingPanel />
        <UsersTable />
        <SessionsTable />
        <GitTokensSection />
      </div>
    </div>
  )
}

function formatDate(date: Date | null | undefined): string {
  if (!date) return EMPTY_CELL
  const parsed = new Date(date)
  if (Number.isNaN(parsed.getTime())) return EMPTY_CELL
  return parsed.toLocaleString()
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  return str.slice(0, maxLen) + '…'
}
