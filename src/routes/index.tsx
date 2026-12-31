import { createFileRoute, redirect } from '@tanstack/react-router'
import { isMarkedSignInWindow } from '@/lib/auth/sign-in-window'

export const Route = createFileRoute('/')({
  ssr: false,
  beforeLoad: () => {
    // The server sends every finished sign-in to this route. A window opened only to sign in then closes itself.
    throw redirect(isMarkedSignInWindow() ? { to: '/sign-in-window', search: { signedIn: true } } : { to: '/docker' })
  },
})
