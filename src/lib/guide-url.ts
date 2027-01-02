export const REPOSITORY_URL = 'https://github.com/jaredglaser/homelab-manager'
export const GUIDES_DIR = 'docs'

const RELEASE_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

/**
 * A page of the guides as it was at the release this build came from, or main's for any other build.
 * `page` is a path in docs/ with an optional heading, such as `backup.md#start-over`.
 */
export function guideUrl(page = 'README.md'): string {
  const buildRef = import.meta.env.VITE_GUIDE_REF
  const ref = typeof buildRef === 'string' && RELEASE_TAG.test(buildRef) ? buildRef : 'main'
  return `${REPOSITORY_URL}/blob/${ref}/${GUIDES_DIR}/${page}`
}
