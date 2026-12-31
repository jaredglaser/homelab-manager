import { guideUrl } from '@/lib/guide-url'

const LINK_CLASSES = 'text-info underline underline-offset-2 hover:opacity-80'

/**
 * Links to a section of the self-hosting guide. Unlike the demo banner's links this renders
 * whatever the mode, because a recovery step is exactly what an operator needs mid-failure.
 */
export function DocLink({ anchor, children }: { anchor: string; children: React.ReactNode }) {
  return (
    <a
      href={guideUrl(anchor)}
      target="_blank"
      rel="noopener noreferrer"
      className={LINK_CLASSES}
    >
      {children}
    </a>
  )
}
