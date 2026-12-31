import { useEffect, useRef } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAtomValue } from 'jotai'
import { proxmoxLastUpdateAtom } from '@/hooks/settingsAtom'
import { startPing } from '@/lib/utils/ping'
import { cn } from '@/lib/utils/cn'

const DOT_TONE_CLASS = {
  idle: 'bg-muted-foreground opacity-40',
  active: 'bg-indicator-active opacity-100',
  late: 'bg-indicator-late opacity-30',
}
const dotClass = (tone: keyof typeof DOT_TONE_CLASS) =>
  cn('absolute w-2 h-2 rounded-full transition-all duration-300', DOT_TONE_CLASS[tone])

export function UpdateIndicator({ expectedInterval }: { expectedInterval: number }) {
  const lastUpdate = useAtomValue(proxmoxLastUpdateAtom)
  const dotRef = useRef<HTMLDivElement>(null)
  const pingRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const dot = dotRef.current

    if (lastUpdate === 0) {
      if (dot) { dot.className = dotClass('idle') }
      return
    }

    // Reset to active state
    if (dot) { dot.className = dotClass('active') }
    const stopPing = pingRef.current ? startPing(pingRef.current) : undefined

    // After twice the expected interval plus a 5s grace period, dim the dot to signal stale data
    const lateThreshold = expectedInterval * 2 + 5000
    const lateCheckTimer = setTimeout(() => {
      if (dot) { dot.className = dotClass('late') }
    }, lateThreshold)

    return () => {
      stopPing?.()
      clearTimeout(lateCheckTimer)
    }
  }, [lastUpdate, expectedInterval])

  const lastUpdatedDate = lastUpdate > 0 ? new Date(lastUpdate) : null
  const tooltipTitle = lastUpdatedDate
    ? `Last updated: ${lastUpdatedDate.toLocaleTimeString()}`
    : 'No data yet'

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            className="relative inline-flex items-center justify-center w-2 h-2"
            role="status"
            aria-label={tooltipTitle}
            tabIndex={0}
          />
        }
      >
        <div
          ref={dotRef}
          className={dotClass('idle')}
        />
        <div
          ref={pingRef}
          className="absolute w-2 h-2 rounded-full bg-indicator-active opacity-0 will-change-[transform,opacity]"
        />
      </TooltipTrigger>
      <TooltipContent side="bottom">{tooltipTitle}</TooltipContent>
    </Tooltip>
  )
}
