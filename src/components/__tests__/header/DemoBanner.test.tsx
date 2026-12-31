import { afterEach, describe, it, expect } from 'bun:test'
import { render, screen, fireEvent } from '@testing-library/react'
import { DemoBanner } from '@/components/header/DemoBanner'
import { guideUrl, REPOSITORY_URL } from '@/lib/guide-url'

describe('DemoBanner', () => {
  const originalRef = import.meta.env.VITE_GUIDE_REF
  afterEach(() => {
    if (originalRef === undefined) delete import.meta.env.VITE_GUIDE_REF
    else import.meta.env.VITE_GUIDE_REF = originalRef
  })

  it('opens the guide of the release it was built from', () => {
    import.meta.env.VITE_GUIDE_REF = 'v0.4.0'
    render(<DemoBanner />)
    expect(screen.getByText('Self-host guide').getAttribute('href')).toContain('/blob/v0.4.0/')
  })

  it('renders the Self-host guide link with correct attributes', () => {
    render(<DemoBanner />)
    const link = screen.getByText('Self-host guide')
    expect(link.getAttribute('href')).toBe(guideUrl())
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('renders the GitHub link with correct attributes', () => {
    render(<DemoBanner />)
    const link = screen.getByText('GitHub')
    expect(link.getAttribute('href')).toBe(REPOSITORY_URL)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('hides the banner when the close button is clicked', () => {
    render(<DemoBanner />)
    const closeButton = screen.getByRole('button')
    expect(screen.getByText('Self-host guide')).not.toBeNull()
    fireEvent.click(closeButton)
    expect(screen.queryByText('Self-host guide')).toBeNull()
  })

  it('renders demo mode text', () => {
    render(<DemoBanner />)
    expect(screen.getByText('Demo mode')).not.toBeNull()
  })
})
