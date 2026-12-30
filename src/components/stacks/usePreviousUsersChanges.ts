import { useCallback, useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { UseFormReturn } from 'react-hook-form'
import type { StackFormValues } from '@/components/stacks/stack-form'
import { useToast } from '@/hooks/toastAtom'
import type { AuthUser } from '@/lib/auth/types'
import { VARIABLE_VALUES_QUERY_KEY } from '@/lib/constants/stacks-keys'

function questionCopy(readOnly: boolean, secretsDirty: boolean): string {
  if (!readOnly) return 'This page has unsaved changes from before you signed in. Keep them to go on editing, or discard them to load the saved version.'
  const secrets = secretsDirty ? " Unsaved secrets are removed either way, because your role can't see them." : ''
  return `This page has unsaved changes, but your role can't save them. Keep them if someone else will sign in here to save them, or discard them to load the saved version.${secrets}`
}

interface Options {
  form: UseFormReturn<StackFormValues>
  stackName: string
  signedInUser: AuthUser | null
  /** The signed-in user's role can neither save nor see secrets. */
  readOnly: boolean
  composeDirty: boolean
  secretsDirty: boolean
}

/** Handles a different user signing in while the stack editor is open. `ask` is true when the new user has to decide about the previous user's unsaved changes. Secrets that the new user's role can't see are removed. */
export function usePreviousUsersChanges({ form, stackName, signedInUser, readOnly, composeDirty, secretsDirty }: Options) {
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const [pageUser, setPageUser] = useState<AuthUser | null>(null)
  const [removal, setRemoval] = useState<{ hadUnsaved: boolean } | null>(null)

  const userChanged = signedInUser !== null && signedInUser.id !== pageUser?.id
  // Unsaved secrets are removed for a read-only user whatever they answer, so only an unsaved compose file is worth a question.
  const ask = userChanged && pageUser !== null && (composeDirty || (secretsDirty && !readOnly))
  if (userChanged && !ask) {
    if (readOnly && pageUser !== null) setRemoval({ hadUnsaved: secretsDirty })
    setPageUser(signedInUser)
  }

  const removeSecrets = useCallback(() => {
    form.unregister('secrets')
    queryClient.removeQueries({ queryKey: [VARIABLE_VALUES_QUERY_KEY, stackName] })
  }, [form, queryClient, stackName])

  useEffect(() => {
    if (!removal) return
    removeSecrets()
    if (removal.hadUnsaved) showToast("Unsaved secrets were removed, because your role can't see them.", 'info')
  }, [removal, removeSecrets, showToast])

  function keep() {
    if (readOnly) removeSecrets()
    setPageUser(signedInUser)
    // Load everything again: this page's data came with the previous user's role, and the new user may have another one.
    void queryClient.invalidateQueries()
  }

  return { ask, question: questionCopy(readOnly, secretsDirty), keep }
}
