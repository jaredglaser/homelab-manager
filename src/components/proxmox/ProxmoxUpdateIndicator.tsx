import { useEffect, useRef } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAtomValue } from 'jotai'
import { proxmoxLastUpdateAtom } from '@/hooks/settingsAtom'

const DOT_CLASS = {
  idle: 'absolute w-2 h-2 rounded-full transition-all duration-300 bg-muted-foreground opacity-40',
  active: 'absolute w-2 h-2 rounded-full transition-all duration-300 bg-indicator-active opacity-100',
  late: 'absolute w-2 h-2 rounded-full transition-all duration-300 bg-indicator-late opacity-30',
}
const PING_CLASS = {
  idle: 'absolute w-2 h-2 bg-muted-foreground rounded-full opacity-0',
  pulsing: 'absolute w-2 h-2 bg-indicator-active rounded-full animate-ping opacity-75',
  done: 'absolute w-2 h-2 bg-indicator-active rounded-full opacity-0',
}

export function UpdateIndicator({ expectedInterval }: { expectedInterval: number }) {
  const lastUpdate = useAtomValue(proxmoxLastUpdateAtom)
  const dotRef = useRef<HTMLDivElement>(null)
  const pingRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const dot = dotRef.current
    const ping = pingRef.current

    if (lastUpdate === 0) {
      if (dot) { dot.className = DOT_CLASS.idle }
      if (ping) { ping.className = PING_CLASS.idle }
      return
    }

    // Reset to active state
    if (dot) { dot.className = DOT_CLASS.active }
    if (ping) { ping.className = PING_CLASS.pulsing }

    const pulseTimer = setTimeout(() => {
      if (ping) { ping.className = PING_CLASS.done }
    }, 1000)

    // After twice the expected interval plus a 5s grace period, dim the dot to signal stale data
    const lateThreshold = expectedInterval * 2 + 5000
    const lateCheckTimer = setTimeout(() => {
      if (dot) { dot.className = DOT_CLASS.late }
      if (ping) { ping.className = PING_CLASS.done }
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
          className={DOT_CLASS.idle}
        />
        <div
          ref={pingRef}
          className={PING_CLASS.done}
        />
      </TooltipTrigger>
      <TooltipContent side="bottom">{tooltipTitle}</TooltipContent>
    </Tooltip>
  )
}
