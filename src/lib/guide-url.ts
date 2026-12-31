export const REPOSITORY_URL = 'https://github.com/jaredglaser/homelab-manager'
export const GUIDE_PATH = 'self-hosting/README.md'

const RELEASE_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

/** The self-hosting guide as it was at the release this build came from, or main's for any other build. */
export function guideUrl(anchor?: string): string {
  const buildRef = import.meta.env.VITE_GUIDE_REF
  const ref = typeof buildRef === 'string' && RELEASE_TAG.test(buildRef) ? buildRef : 'main'
  return `${REPOSITORY_URL}/blob/${ref}/${GUIDE_PATH}${anchor ? `#${anchor}` : ''}`
}
