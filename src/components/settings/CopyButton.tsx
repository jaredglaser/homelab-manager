import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Copy, Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { COPY_FEEDBACK_MS } from '@/lib/constants/ui-timing'

export const COPY_FAILED_MESSAGE = 'Your browser blocked copying. Copy the highlighted text yourself.'

async function copyText(text: string, button: HTMLElement): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch (error) {
    console.error('Clipboard API refused the copy, trying execCommand:', error)
  }
  return button.isConnected && copyThroughTextarea(text)
}

function copyThroughTextarea(text: string): boolean {
  const focused = document.activeElement
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only copy path on a plain-HTTP origin
    return document.execCommand('copy')
  } catch (error) {
    console.error('execCommand could not copy:', error)
    return false
  } finally {
    ta.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

/** The nearest element around the button that shows exactly the text it copies. */
function findShownText(text: string, button: HTMLElement): Element | undefined {
  for (let around = button.parentElement; around; around = around.parentElement) {
    const shown = Array.from(around.querySelectorAll('*')).find((el) => el.textContent === text)
    if (shown) return shown
  }
  return undefined
}

export default function CopyButton({ text, label, inline = false }: { text: string; label: string; inline?: boolean }) {
  const [copied, setCopied] = useState(false)
  const [highlighted, setHighlighted] = useState<Element | null>(null)
  const [hintOpen, setHintOpen] = useState(false)
  const latestPress = useRef(0)
  const failed = highlighted !== null

  useEffect(() => {
    if (!highlighted) return
    const clearOnceDeselected = () => {
      const selection = document.getSelection()
      if (!selection || selection.isCollapsed || !selection.containsNode(highlighted, true)) setHighlighted(null)
    }
    document.addEventListener('selectionchange', clearOnceDeselected)
    return () => document.removeEventListener('selectionchange', clearOnceDeselected)
  }, [highlighted])

  async function handleCopy({ currentTarget: button }: MouseEvent<HTMLElement>) {
    const press = ++latestPress.current
    setHighlighted(null)

    const worked = await copyText(text, button)
    if (press !== latestPress.current || !button.isConnected) return

    setCopied(worked)
    if (worked) {
      setTimeout(() => {
        if (press === latestPress.current) setCopied(false)
      }, COPY_FEEDBACK_MS)
      return
    }
    const shown = findShownText(text, button)
    if (!shown) {
      console.error(`Copying ${label} failed, and the page shows no text to highlight for it`)
      return
    }
    document.getSelection()?.selectAllChildren(shown)
    setHighlighted(shown)
  }

  const hint = copied ? 'Copied!' : `Copy ${label}`

  return (
    <>
      <Tooltip
        open={failed || hintOpen}
        onOpenChange={(open, { reason }) => {
          setHintOpen(open)
          if (reason === 'escape-key') setHighlighted(null)
        }}
      >
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={`transition-colors duration-150 ${copied ? 'text-primary' : 'text-foreground'} ${inline ? 'size-[1.25em]' : ''}`}
              onClick={(event) => { void handleCopy(event) }}
              aria-label={`Copy ${label}`}
            />
          }
        >
          {copied
            ? <Check size={14} className={`animate-in zoom-in-50 duration-200 ${inline ? 'size-[0.9em]' : ''}`} />
            : <Copy size={14} className={`animate-in fade-in duration-200 ${inline ? 'size-[0.9em]' : ''}`} />}
        </TooltipTrigger>
        <TooltipContent>{failed ? COPY_FAILED_MESSAGE : hint}</TooltipContent>
      </Tooltip>
      {failed && <span role="alert" className="sr-only">{COPY_FAILED_MESSAGE}</span>}
    </>
  )
}
