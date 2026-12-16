import { CodeBlock } from '@/components/shared/CodeBlock'

interface ComposeFileStepProps {
  composeYaml: string
}

export default function ComposeFileStep({ composeYaml }: ComposeFileStepProps) {
  return (
    <div className="flex flex-col gap-3" data-testid="step-compose">
      <p className="text-sm text-muted-foreground">
        Create this file on the target host:
      </p>

      <CodeBlock title="docker-compose.yml" copyLabel="docker-compose.yml" text={composeYaml} />
    </div>
  )
}
