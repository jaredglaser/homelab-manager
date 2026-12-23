import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { DocLink } from '@/components/shared/DocLink'
import { isStacksRepositoryMissing } from '@/lib/errors/server-fn-error-copy'

interface StacksLoadFailureProps {
  error: Error
  onCheckAgain: () => void
  isChecking: boolean
}

export default function StacksLoadFailure({ error, onCheckAgain, isChecking }: Readonly<StacksLoadFailureProps>) {
  return (
    <div className="mb-4 flex max-w-xl flex-col items-start gap-3">
      <Alert variant="error">
        {isStacksRepositoryMissing(error) ? (
          <AlertDescription>
            The stacks repository is not in its folder. Check that its storage is mounted, restart the web container,
            then press Check again. If you removed or replaced the repository on purpose, follow &quot;
            <DocLink anchor="start-over">Start over</DocLink>&quot; in the guide.
          </AlertDescription>
        ) : <AlertDescription>Failed to load stacks: {error.message}</AlertDescription>}
      </Alert>
      <Button variant="outline" size="sm" disabled={isChecking} onClick={onCheckAgain}>
        Check again
      </Button>
    </div>
  )
}
