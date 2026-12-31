import { AlertTriangle } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { useSession } from '@/hooks/useAuth'
import { useSettledLiveState } from '@/hooks/useSettledLiveState'

export const LIVE_CONNECTION_UNREACHED =
  'Live data does not reach this page. If you use a reverse proxy, turn on WebSocket support for this app. Otherwise check that the server is running.'
export const LIVE_CONNECTION_LOST =
  'The live connection was lost, so what you see may be old. Trying to reconnect.'

export function LiveConnectionNotice() {
  const state = useSettledLiveState()
  const session = useSession()
  if (state !== 'unreached' && state !== 'lost') return null
  // The server refuses the live connection until it can check the session again, so a proxy is not the cause.
  if (session.status === 'database-away') return null
  return (
    <div className="shrink-0 px-2 pb-2 sm:px-4">
      <Alert variant="warning">
        <AlertTriangle />
        <AlertDescription>{state === 'lost' ? LIVE_CONNECTION_LOST : LIVE_CONNECTION_UNREACHED}</AlertDescription>
      </Alert>
    </div>
  )
}
