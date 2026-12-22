import { spyOn } from 'bun:test'

/** Runs `body` with every element animating until it calls `fadedOut`, so a closed modal stays on the page while it fades out. */
export async function withSlowFade(body: (fadedOut: () => void) => Promise<void>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const fade = { finished: promise, playState: 'running', pending: false, effect: null }
  const getAnimations = spyOn(Element.prototype, 'getAnimations').mockImplementation(() => [fade as unknown as Animation])
  globalThis.BASE_UI_ANIMATIONS_DISABLED = false
  try {
    await body(resolve)
  } finally {
    globalThis.BASE_UI_ANIMATIONS_DISABLED = true
    getAnimations.mockRestore()
  }
}
