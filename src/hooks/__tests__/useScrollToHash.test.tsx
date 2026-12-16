import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test'
import { render } from '@testing-library/react'
import '@/lib/test/testing-library'
import { mockModule } from '@/lib/test/mock-module'
import type * as Router from '@tanstack/react-router'

let hash = ''

mockModule<typeof Router>('@tanstack/react-router', (real) => ({
  ...real,
  useLocation: <T,>(opts?: { select?: (location: { hash: string }) => T }) => opts?.select?.({ hash }),
}))

const { useScrollToHash } = await import('@/hooks/useScrollToHash')

function Page({ withTarget }: Readonly<{ withTarget: boolean }>) {
  useScrollToHash()
  return withTarget ? (
    <div>
      <header data-testid="page-title" />
      <main>
        <section data-testid="docker-hosts" />
        <section id="proxmox" />
        <section data-testid="below" />
      </main>
    </div>
  ) : null
}

class FakeResizeObserver implements ResizeObserver {
  static readonly instances: FakeResizeObserver[] = []
  readonly observed: Element[] = []
  connected = true
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this)
  }
  observe(el: Element) { this.observed.push(el) }
  unobserve() {}
  disconnect() { this.connected = false }
  report() { if (this.connected) this.callback([], this) }
}

function pushTargetDown(target: HTMLElement, top: number) {
  Object.defineProperty(target, 'offsetTop', { configurable: true, value: top })
}

describe('useScrollToHash', () => {
  const scrollIntoView = mock((_options?: boolean | ScrollIntoViewOptions) => undefined)
  const original = Element.prototype.scrollIntoView
  let frames: FrameRequestCallback[] = []
  let rafSpy: ReturnType<typeof spyOn<typeof globalThis, 'requestAnimationFrame'>>
  let cancelSpy: ReturnType<typeof spyOn<typeof globalThis, 'cancelAnimationFrame'>>

  const originalResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    FakeResizeObserver.instances.length = 0
    globalThis.ResizeObserver = FakeResizeObserver
    scrollIntoView.mockClear()
    Element.prototype.scrollIntoView = scrollIntoView
    frames = []
    rafSpy = spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback))
    cancelSpy = spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined)
  })

  afterEach(() => {
    Element.prototype.scrollIntoView = original
    globalThis.ResizeObserver = originalResizeObserver
    rafSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it('scrolls the element the hash names into view', () => {
    hash = 'proxmox'
    render(<Page withTarget />)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.contexts[0]).toBe(document.getElementById('proxmox'))
    expect(frames).toHaveLength(0)
  })

  it('puts the element back when a list above it loads and pushes it down', () => {
    hash = 'proxmox'
    const view = render(<Page withTarget />)
    const target = document.getElementById('proxmox')!
    const [observer] = FakeResizeObserver.instances
    expect(observer.observed).toEqual([view.getByTestId('docker-hosts'), view.getByTestId('page-title')])

    observer.report()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    pushTargetDown(target, 240)
    observer.report()
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
    expect(scrollIntoView.mock.calls[1]).toEqual([{ behavior: 'instant', block: 'start' }])
    expect(scrollIntoView.mock.contexts[1]).toBe(target)
  })

  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('leaves the page where the user put it after a %s', (type) => {
    hash = 'proxmox'
    render(<Page withTarget />)
    const target = document.getElementById('proxmox')!

    window.dispatchEvent(new Event(type))
    pushTargetDown(target, 240)
    FakeResizeObserver.instances[0].report()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('stops watching on unmount', () => {
    hash = 'proxmox'
    const view = render(<Page withTarget />)
    view.unmount()
    expect(FakeResizeObserver.instances[0].connected).toBe(false)
  })

  it('does nothing without a hash', () => {
    hash = ''
    render(<Page withTarget />)
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(frames).toHaveLength(0)
  })

  it('opens at the top, with no error, when nothing on the page has that id', () => {
    hash = 'managed-hosts'
    render(<Page withTarget />)
    for (const frame of frames) frame(0)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('tries once more on the next frame for an element that is not there yet, and drops the retry on unmount', () => {
    hash = 'proxmox'
    const view = render(<Page withTarget={false} />)
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)

    const late = document.createElement('section')
    late.id = 'proxmox'
    document.body.appendChild(late)
    try {
      frames[0](0)
      expect(scrollIntoView.mock.contexts).toEqual([late])
    } finally {
      late.remove()
    }

    view.unmount()
    expect(cancelSpy).toHaveBeenCalledTimes(1)
  })
})
