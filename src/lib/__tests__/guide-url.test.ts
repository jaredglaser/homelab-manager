import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TLS_FAILURE_CODES } from '@homelab-manager/agent/types'
import { tlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import { GUIDES_DIR, guideUrl, REPOSITORY_URL } from '../guide-url'

const root = join(import.meta.dir, '..', '..', '..')

describe('guideUrl', () => {
  const original = import.meta.env.VITE_GUIDE_REF
  const setRef = (ref: string | undefined) => {
    if (ref === undefined) delete import.meta.env.VITE_GUIDE_REF
    else import.meta.env.VITE_GUIDE_REF = ref
  }
  beforeEach(() => setRef(undefined))
  afterEach(() => setRef(original))

  it.each(['v0.4.0', 'v1.12.3', 'v0.4.0-rc.1'])('opens the guides of release %s', (tag) => {
    setRef(tag)
    expect(guideUrl('backup.md#start-over')).toBe(`https://github.com/jaredglaser/homelab-manager/blob/${tag}/docs/backup.md#start-over`)
  })

  it.each([undefined, '', 'main', 'some-branch', '0.4.0', 'v0.4', 'v0.4.0/../x'])("opens main's guides when the build ref is %p", (ref) => {
    setRef(ref)
    expect(guideUrl()).toBe('https://github.com/jaredglaser/homelab-manager/blob/main/docs/README.md')
  })
})

describe('links to the guides', () => {
  const sources = [...new Bun.Glob('{src,server}/**/*.{ts,tsx}').scanSync(root)]
    .filter((path) => !path.includes('__tests__'))
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf-8') }))

  // A release tag holds this same tree, so a file and section that exist here exist at the tag.
  it('point at a file and sections that exist', () => {
    const exists = (link: string) => {
      const [page, anchor = ''] = link.split('#')
      const file = join(root, GUIDES_DIR, page)
      if (!existsSync(file)) return false
      const headings = [...readFileSync(file, 'utf-8').matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
        heading.toLowerCase().replaceAll(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'))
      return anchor === '' || headings.includes(anchor)
    }
    const inJsx = sources.flatMap(({ text }) => [...text.matchAll(/<DocLink\s+page="([^"]+)"/g)].map(([, page]) => page))
    const inTlsCopy = TLS_FAILURE_CODES.flatMap((code) => tlsFailureGuidance(code).docPage ?? [])
    expect(inJsx.length).toBeGreaterThan(0)
    expect(inTlsCopy.length).toBeGreaterThan(0)
    expect([...inJsx, ...inTlsCopy].filter((link) => !exists(link))).toEqual([])
  })

  it('are all built by guideUrl', () => {
    const own = sources.filter(({ text }) => text.includes(REPOSITORY_URL) || text.includes('/blob/')).map(({ path }) => path)
    expect(own).toEqual(['src/lib/guide-url.ts'])
  })
})
