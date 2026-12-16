import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { render, screen, waitFor } from '@testing-library/react'
import '@/lib/test/testing-library'
import { setupUser } from '@/lib/test/user-event'
import { CodeBlock, WRAP_LINES_LABEL } from '@/components/shared/CodeBlock'

const TEXT = "sh <<'HLM_SETUP'\n  printf '%s\\n' 'a long line'\\\n' that goes on'\nHLM_SETUP\n"

let writeText: ReturnType<typeof mock>

function withClipboard() {
  const user = setupUser()
  writeText = mock(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, writable: true, configurable: true })
  return user
}

const box = () => screen.getByTestId('code')

describe('CodeBlock', () => {
  beforeEach(() => {
    writeText = mock(() => Promise.resolve())
  })

  it('pins the wrap switch label', () => {
    expect(WRAP_LINES_LABEL).toBe('Wrap lines')
  })

  it('shows its title and the text exactly, and Copy copies byte for byte what the box shows', async () => {
    const user = withClipboard()
    render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} testId="code" />)
    expect(screen.getByText('Setup script')).toBeDefined()
    expect(box().textContent).toBe(TEXT)
    await user.click(screen.getByRole('button', { name: 'Copy setup script' }))
    expect(writeText).toHaveBeenCalledWith(box().textContent)
  })

  it('has no wrap switch unless asked for one', () => {
    render(<CodeBlock title=".env" copyLabel=".env" text={TEXT} testId="code" />)
    expect(screen.queryByRole('button', { name: WRAP_LINES_LABEL })).toBeNull()
    expect(box().className).not.toContain('whitespace-pre-wrap')
  })

  it('sizes the box to its longest line only when asked to', () => {
    const { unmount } = render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} fitContent testId="code" />)
    expect(box().className).toContain('w-max')
    unmount()
    render(<CodeBlock title=".env" copyLabel=".env" text={TEXT} testId="code" />)
    expect(box().className).not.toContain('w-max')
  })

  it('lets a keyboard reach the box to scroll it, and names the box by its title', () => {
    render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} testId="code" />)
    expect(box().tabIndex).toBe(0)
    expect(screen.getByLabelText('Setup script')).toBe(box())
  })

  it('starts with lines unwrapped, wraps them while pressed, and still copies the text without added breaks', async () => {
    const user = withClipboard()
    render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} wrapToggle testId="code" />)
    const toggle = screen.getByRole('button', { name: WRAP_LINES_LABEL })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(box().className).not.toContain('whitespace-pre-wrap')

    await user.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(box().className).toContain('whitespace-pre-wrap')
    expect(box().className).toContain('wrap-anywhere')
    expect(box().textContent).toBe(TEXT)
    await user.click(screen.getByRole('button', { name: 'Copy setup script' }))
    expect(writeText).toHaveBeenCalledWith(TEXT)

    await user.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(box().className).not.toContain('whitespace-pre-wrap')
  })

  it('names the wrap switch in its tooltip', async () => {
    const user = setupUser()
    render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} wrapToggle testId="code" />)
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: WRAP_LINES_LABEL }))
    await waitFor(() => expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe(WRAP_LINES_LABEL))
  })

  it('forgets the wrap switch when it is shown again', async () => {
    const user = setupUser()
    const { unmount } = render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} wrapToggle testId="code" />)
    await user.click(screen.getByRole('button', { name: WRAP_LINES_LABEL }))
    expect(screen.getByRole('button', { name: WRAP_LINES_LABEL }).getAttribute('aria-pressed')).toBe('true')
    unmount()
    render(<CodeBlock title="Setup script" copyLabel="setup script" text={TEXT} wrapToggle testId="code" />)
    expect(screen.getByRole('button', { name: WRAP_LINES_LABEL }).getAttribute('aria-pressed')).toBe('false')
  })
})
