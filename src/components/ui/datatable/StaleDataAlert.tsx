import { Alert, AlertDescription } from '@/components/ui/alert'
import { CommandText } from '@/components/shared/CommandText'
import { useSettledLiveState } from '@/hooks/useSettledLiveState'
import { AlertTriangle } from 'lucide-react'

export const NO_NEW_DATA =
  'No new data is arriving, so these numbers are old. Check on the Hosts page that your hosts are online. If they are, the worker has probably stopped. Run `docker compose logs worker` on the server to see why.'

interface StaleDataAlertProps {
  isStale: boolean
}

export function StaleDataAlert({ isStale }: StaleDataAlertProps) {
  // Without a settled connection the page cannot tell old data from data that did not get here yet.
  const canReceive = useSettledLiveState() === 'live'
  if (!isStale || !canReceive) return null
  return (
    <Alert variant="warning" className="mb-3">
      <AlertTriangle size={18} />
      <AlertDescription><CommandText text={NO_NEW_DATA} /></AlertDescription>
    </Alert>
  )
}
