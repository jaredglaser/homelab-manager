import { useEffect, useState } from 'react'
import { useSession } from '@/hooks/useAuth'
import type { AuthUser } from '@/lib/auth/types'

interface PageUser {
  id: number
  canWrite: boolean
}

function toPageUser(user: AuthUser): PageUser {
  return { id: user.id, canWrite: user.role !== 'viewer' }
}

/**
 * Reloads the page when a different user signs in on it, or when its user can no longer save.
 * Returns true from that moment on. The caller must then stop showing the page's content, because
 * unsaved secrets and values already loaded may be hidden from the person who is signed in now.
 */
export function useReloadForOtherUser(): boolean {
  const session = useSession()
  const [pageUser, setPageUser] = useState<PageUser | null>(null)
  const [reloading, setReloading] = useState(false)

  if (session.status === 'signed-in' && !reloading) {
    const user = toPageUser(session.user)
    if (pageUser && (user.id !== pageUser.id || (pageUser.canWrite && !user.canWrite))) setReloading(true)
    else if (user.canWrite !== pageUser?.canWrite) setPageUser(user)
  }

  useEffect(() => {
    if (reloading) window.location.reload()
  }, [reloading])

  return reloading
}
