import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { DocLink } from '@/components/shared/DocLink'
import { STACKS_DATABASE_AWAY_MESSAGE, isStacksRepositoryMissing } from '@/lib/errors/server-fn-error-copy'
import { isDatabaseAwayError } from '@/lib/errors/tagged-server-error'

interface StacksLoadFailureProps {
  error: Error
  onCheckAgain: () => void
  isChecking: boolean
}

export default function StacksLoadFailure({ error, onCheckAgain, isChecking }: Readonly<StacksLoadFailureProps>) {
  if (isDatabaseAwayError(error)) {
    return (
      <Alert variant="error" className="mb-4 max-w-xl">
        <AlertDescription>{STACKS_DATABASE_AWAY_MESSAGE}</AlertDescription>
      </Alert>
    )
  }
  return (
    <div className="mb-4 flex max-w-xl flex-col items-start gap-3">
      <Alert variant="error">
        {isStacksRepositoryMissing(error) ? (
          <AlertDescription>
            The stacks repository is not in its folder. Check that its storage is mounted, restart the web container,
            then press Check again. If you removed, replaced or restored the repository, follow &quot;
            <DocLink page="backup.md#start-over">Start over</DocLink>&quot; in the guide.
          </AlertDescription>
        ) : <AlertDescription>Failed to load stacks: {error.message}</AlertDescription>}
      </Alert>
      <Button variant="outline" size="sm" disabled={isChecking} onClick={onCheckAgain}>
        Check again
      </Button>
    </div>
  )
}
