import { guideUrl } from '@/lib/guide-url'

const LINK_CLASSES = 'text-info underline underline-offset-2 hover:opacity-80'

/**
 * Links to a page of the guides, see `guideUrl`. Unlike the demo banner's links this renders
 * whatever the mode, because a recovery step is exactly what an operator needs mid-failure.
 */
export function DocLink({ page, children }: { page: string; children: React.ReactNode }) {
  return (
    <a
      href={guideUrl(page)}
      target="_blank"
      rel="noopener noreferrer"
      className={LINK_CLASSES}
    >
      {children}
    </a>
  )
}
