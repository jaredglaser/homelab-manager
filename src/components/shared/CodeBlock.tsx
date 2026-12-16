import { useId, useState } from 'react'
import { TextWrap } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import CopyButton from '@/components/settings/CopyButton'
import { cn } from '@/lib/utils/cn'

export const WRAP_LINES_LABEL = 'Wrap lines'

interface CodeBlockProps {
  title: string
  text: string
  /** Names the text in the Copy button, as `Copy <copyLabel>`. */
  copyLabel: string
  /** Off on every mount, so the choice is never remembered. */
  wrapToggle?: boolean
  /** As wide as its longest line, so a parent sized to its content fits the text unwrapped. */
  fitContent?: boolean
  testId?: string
}

export function CodeBlock({ title, text, copyLabel, wrapToggle = false, fitContent = false, testId }: CodeBlockProps) {
  const [wrap, setWrap] = useState(false)
  const titleId = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span id={titleId} className="text-xs font-semibold">{title}</span>
        <div className="flex shrink-0 items-center gap-1">
          {wrapToggle && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={wrap ? 'bg-primary/15 text-primary' : 'text-foreground'}
                    aria-label={WRAP_LINES_LABEL}
                    aria-pressed={wrap}
                    onClick={() => setWrap((on) => !on)}
                  />
                }
              >
                <TextWrap size={14} />
              </TooltipTrigger>
              <TooltipContent>{WRAP_LINES_LABEL}</TooltipContent>
            </Tooltip>
          )}
          <CopyButton text={text} label={copyLabel} />
        </div>
      </div>
      <pre
        className={cn(
          'max-h-[300px] overflow-auto rounded border border-border bg-level1 p-3 font-mono text-xs text-foreground',
          wrap ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre',
          fitContent && 'w-max max-w-full',
        )}
        tabIndex={0}
        aria-labelledby={titleId}
        data-testid={testId}
      >
        {text}
      </pre>
    </div>
  )
}
