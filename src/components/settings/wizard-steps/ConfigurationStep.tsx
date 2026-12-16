import { Alert, AlertDescription } from '@/components/ui/alert'
import { CodeBlock } from '@/components/shared/CodeBlock'

interface ConfigurationStepProps {
  envFile: string
}

export default function ConfigurationStep({ envFile }: ConfigurationStepProps) {
  return (
    <div className="flex flex-col gap-3" data-testid="step-env">
      <p className="text-sm text-muted-foreground">
        Create this file alongside the compose file, then run <code>docker compose up -d</code>:
      </p>

      <CodeBlock title=".env" copyLabel=".env" text={envFile} />

      <Alert variant="info">
        <AlertDescription>
          The compose file embeds this host's <code>AGENT_TRUSTED_PUBKEY</code>, so the agent
          trusts the manager as soon as it starts. After deploying both files, verify the
          connection to provision TLS.
        </AlertDescription>
      </Alert>
    </div>
  )
}
