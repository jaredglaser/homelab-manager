import { useEffect } from 'react'
import { useLocation } from '@tanstack/react-router'

const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

function elementsAbove(target: Element): Element[] {
  const above: Element[] = []
  for (let el: Element | null = target; el && el !== document.body; el = el.parentElement) {
    for (let sibling = el.previousElementSibling; sibling; sibling = sibling.previousElementSibling) above.push(sibling)
  }
  return above
}

function layoutTop(target: HTMLElement): number {
  let top = 0
  for (let el: Element | null = target; el instanceof HTMLElement; el = el.offsetParent) top += el.offsetTop
  return top
}

export function useScrollToHash(): void {
  const hash = useLocation({ select: (l) => l.hash })

  useEffect(() => {
    if (!hash) return
    const stop = new AbortController()
    let observer: ResizeObserver | undefined

    const follow = () => {
      const target = document.getElementById(hash)
      if (!target) return false
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      // Lists above the target load after this scroll and push it down, so it is put back until the user moves the page.
      let top = layoutTop(target)
      observer = new ResizeObserver(() => {
        const moved = layoutTop(target)
        if (moved === top) return
        top = moved
        target.scrollIntoView({ behavior: 'instant', block: 'start' })
      })
      for (const el of elementsAbove(target)) observer.observe(el)
      for (const type of USER_SCROLL_EVENTS) {
        window.addEventListener(type, () => observer?.disconnect(), { capture: true, passive: true, signal: stop.signal })
      }
      return true
    }

    const raf = follow() ? undefined : requestAnimationFrame(follow)
    return () => {
      if (raf !== undefined) cancelAnimationFrame(raf)
      observer?.disconnect()
      stop.abort()
    }
  }, [hash])
}
