import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { DocLink } from '@/components/shared/DocLink'

interface StacksRepositoryMissingProps {
  onCheckAgain: () => void
  isChecking: boolean
}

export default function StacksRepositoryMissing({ onCheckAgain, isChecking }: Readonly<StacksRepositoryMissingProps>) {
  return (
    <div className="flex max-w-xl flex-col items-start gap-3">
      <Alert variant="error">
        <AlertDescription>
          The stacks repository is not in its folder. Check that its storage is mounted, restart the web container, then
          press Check again. If you removed or replaced the repository on purpose, follow &quot;
          <DocLink anchor="start-over">Start over</DocLink>&quot; in the guide.
        </AlertDescription>
      </Alert>
      <Button variant="outline" size="sm" disabled={isChecking} onClick={onCheckAgain}>
        Check again
      </Button>
    </div>
  )
}
