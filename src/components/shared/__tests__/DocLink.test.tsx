import { afterEach, describe, expect, it } from 'bun:test'
import { render, screen } from '@testing-library/react'
import { DocLink } from '@/components/shared/DocLink'

describe('DocLink', () => {
  const originalRef = import.meta.env.VITE_GUIDE_REF
  afterEach(() => {
    if (originalRef === undefined) delete import.meta.env.VITE_GUIDE_REF
    else import.meta.env.VITE_GUIDE_REF = originalRef
  })

  it('opens its section in the guide of the release it was built from', () => {
    import.meta.env.VITE_GUIDE_REF = 'v0.4.0'
    render(<DocLink page="backup.md#start-over">Start over</DocLink>)
    const href = screen.getByRole('link', { name: 'Start over' }).getAttribute('href')
    expect(href).toContain('/blob/v0.4.0/')
    expect(href).toEndWith('#start-over')
  })
})
