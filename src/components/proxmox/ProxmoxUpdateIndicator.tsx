import { useEffect, useRef } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAtomValue } from 'jotai'
import { proxmoxLastUpdateAtom } from '@/hooks/settingsAtom'
import { cn } from '@/lib/utils/cn'

const DOT_TONE_CLASS = {
  idle: 'bg-muted-foreground opacity-40',
  active: 'bg-indicator-active opacity-100',
  late: 'bg-indicator-late opacity-30',
}
const PING_TONE_CLASS = {
  idle: 'bg-muted-foreground opacity-0',
  pulsing: 'bg-indicator-active animate-ping opacity-75',
  done: 'bg-indicator-active opacity-0',
}
const dotClass = (tone: keyof typeof DOT_TONE_CLASS) =>
  cn('absolute w-2 h-2 rounded-full transition-all duration-300', DOT_TONE_CLASS[tone])
const pingClass = (tone: keyof typeof PING_TONE_CLASS) => cn('absolute w-2 h-2 rounded-full', PING_TONE_CLASS[tone])

export function UpdateIndicator({ expectedInterval }: { expectedInterval: number }) {
  const lastUpdate = useAtomValue(proxmoxLastUpdateAtom)
  const dotRef = useRef<HTMLDivElement>(null)
  const pingRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const dot = dotRef.current
    const ping = pingRef.current

    if (lastUpdate === 0) {
      if (dot) { dot.className = dotClass('idle') }
      if (ping) { ping.className = pingClass('idle') }
      return
    }

    // Reset to active state
    if (dot) { dot.className = dotClass('active') }
    if (ping) { ping.className = pingClass('pulsing') }

    const pulseTimer = setTimeout(() => {
      if (ping) { ping.className = pingClass('done') }
    }, 1000)

    // After twice the expected interval plus a 5s grace period, dim the dot to signal stale data
    const lateThreshold = expectedInterval * 2 + 5000
    const lateCheckTimer = setTimeout(() => {
      if (dot) { dot.className = dotClass('late') }
      if (ping) { ping.className = pingClass('done') }
    }, lateThreshold)

    return () => {
      clearTimeout(pulseTimer)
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
          className={pingClass('done')}
        />
      </TooltipTrigger>
      <TooltipContent side="bottom">{tooltipTitle}</TooltipContent>
    </Tooltip>
  )
}
