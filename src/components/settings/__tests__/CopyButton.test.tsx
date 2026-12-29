import { describe, it, expect, mock, spyOn, beforeEach, afterEach, jest, type Mock } from 'bun:test'
import { render, screen, act, waitFor } from '@testing-library/react'
import '@/lib/test/testing-library'
import CopyButton, { COPY_FAILED_MESSAGE } from '@/components/settings/CopyButton'
import { CodeBlock } from '@/components/shared/CodeBlock'
import { CommandText } from '@/components/shared/CommandText'
import { COPY_FEEDBACK_MS } from '@/lib/constants/ui-timing'
import { setupUser, activateWithKey, type TestUser } from '@/lib/test/user-event'

describe('CopyButton', () => {
  let writeTextMock: ReturnType<typeof mock>

  const tooltipText = () => document.querySelector('[data-slot="tooltip-content"]')?.textContent

  // The tooltip opens on keyboard focus and closes on press, so tab away and back to read it after a click.
  async function reopenTooltip(user: TestUser) {
    await user.tab()
    await user.tab()
    await waitFor(() => expect(tooltipText()).toBeDefined())
  }

  const waitForCheck = () => waitFor(() => expect(document.querySelector('.lucide-check')).not.toBeNull())

  function advance(ms: number) {
    act(() => {
      jest.advanceTimersByTime(ms)
    })
  }

  function setupUserWithClipboard(clipboard: unknown) {
    const user = setupUser()
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, writable: true, configurable: true })
    return user
  }

  beforeEach(() => {
    writeTextMock = mock(() => Promise.resolve())
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('renders the copy icon, not the check icon, before anything is copied', () => {
    render(<CopyButton text="hello" label="greeting" />)
    const button = screen.getByLabelText('Copy greeting')
    expect(button.querySelector('.lucide-copy')).not.toBeNull()
    expect(button.querySelectorAll('.lucide-check').length).toBe(0)
  })

  it('shows the Copy label tooltip before anything is copied', async () => {
    const user = setupUser()
    render(<CopyButton text="hello" label="token" />)
    await user.tab()
    expect(tooltipText()).toBe('Copy token')
  })

  it('calls navigator.clipboard.writeText with the text prop when clicked', async () => {
    const user = setupUserWithClipboard({ writeText: writeTextMock })
    render(<CopyButton text="my-secret-token" label="token" />)
    await user.click(screen.getByLabelText('Copy token'))
    await waitForCheck()
    expect(writeTextMock).toHaveBeenCalledTimes(1)
    expect(writeTextMock).toHaveBeenCalledWith('my-secret-token')
  })

  it.each(['{Enter}', ' '] as const)('copies when activated from the keyboard with %j', async (key) => {
    const user = setupUserWithClipboard({ writeText: writeTextMock })
    render(<CopyButton text="my-secret-token" label="token" />)
    await activateWithKey(user, screen.getByLabelText('Copy token'), key)
    await waitForCheck()
    expect(writeTextMock).toHaveBeenCalledTimes(1)
    expect(writeTextMock).toHaveBeenCalledWith('my-secret-token')
  })

  it('switches to the check icon and a Copied! tooltip after clicking', async () => {
    const user = setupUser()
    render(<CopyButton text="hello" label="greeting" />)
    const button = screen.getByLabelText('Copy greeting')
    await user.click(button)
    await waitForCheck()
    expect(button.querySelectorAll('.lucide-copy').length).toBe(0)
    await reopenTooltip(user)
    expect(tooltipText()).toBe('Copied!')
  })

  it('shows the check icon only once the copy is done, and for exactly COPY_FEEDBACK_MS from then', async () => {
    let finish: () => void = () => undefined
    const written = new Promise<void>((resolve) => { finish = resolve })
    const user = setupUserWithClipboard({ writeText: () => written })
    render(<CopyButton text="hello" label="greeting" />)
    const button = screen.getByLabelText('Copy greeting')
    await user.click(button)
    expect(button.querySelector('.lucide-check')).toBeNull()

    await act(async () => {
      finish()
      await written
    })
    advance(COPY_FEEDBACK_MS - 1)
    expect(button.querySelector('.lucide-check')).not.toBeNull()
    advance(1)
    expect(button.querySelector('.lucide-check')).toBeNull()
  })

  it('shows the check icon until the feedback delay has passed, then reverts to the copy icon and the Copy label tooltip', async () => {
    const user = setupUser()
    render(<CopyButton text="hello" label="greeting" />)
    const button = screen.getByLabelText('Copy greeting')
    await user.click(button)
    await waitForCheck()

    advance(COPY_FEEDBACK_MS - 100)
    expect(button.querySelector('.lucide-check')).not.toBeNull()

    advance(150)
    expect(button.querySelector('.lucide-copy')).not.toBeNull()
    expect(button.querySelectorAll('.lucide-check').length).toBe(0)
    await reopenTooltip(user)
    expect(tooltipText()).toBe('Copy greeting')
  })

  describe('on insecure origins where navigator.clipboard is undefined', () => {
    let copiedValues: string[]

    beforeEach(() => {
      copiedValues = []
      Object.defineProperty(document, 'execCommand', {
        value: mock((command: string) => {
          const ta = document.querySelector('textarea')
          copiedValues.push(`${command}:${ta?.value}:${ta?.value.slice(ta.selectionStart, ta.selectionEnd)}`)
          return true
        }),
        writable: true,
        configurable: true,
      })
    })

    afterEach(() => {
      delete (document as { execCommand?: unknown }).execCommand
    })

    it('copies the text through a temporary textarea and removes it afterwards', async () => {
      const user = setupUserWithClipboard(undefined)
      render(<CopyButton text="insecure-token" label="token" />)
      await user.click(screen.getByLabelText('Copy token'))
      await waitForCheck()
      expect(copiedValues).toEqual(['copy:insecure-token:insecure-token'])
      expect(document.querySelectorAll('textarea').length).toBe(0)
    })

    it('still gives copied feedback and reverts it', async () => {
      const user = setupUserWithClipboard(undefined)
      render(<CopyButton text="insecure" label="token" />)
      const button = screen.getByLabelText('Copy token')
      await user.click(button)
      await waitForCheck()

      advance(COPY_FEEDBACK_MS + 50)

      expect(button.querySelector('.lucide-copy')).not.toBeNull()
    })
  })

  describe('when the browser refuses to copy', () => {
    let execCommand: ReturnType<typeof mock>
    let consoleError: Mock<typeof console.error>
    const refuse = () => Promise.reject<undefined>(new Error('NotAllowedError'))
    function throwBlocked(): boolean {
      throw new Error('blocked')
    }
    const button = () => screen.getByRole('button', { name: /^Copy / })
    const highlightedText = () => document.getSelection()?.toString()

    beforeEach(() => {
      consoleError = spyOn(console, 'error').mockImplementation(() => undefined)
      execCommand = mock(() => false)
      Object.defineProperty(document, 'execCommand', { value: execCommand, writable: true, configurable: true })
    })

    afterEach(() => {
      consoleError.mockRestore()
      delete (document as { execCommand?: unknown }).execCommand
      act(() => document.getSelection()?.removeAllRanges())
    })

    function expectFailureShown() {
      expect(screen.getByRole('alert').textContent).toBe(COPY_FAILED_MESSAGE)
      expect(tooltipText()).toBe(COPY_FAILED_MESSAGE)
      expect(button().querySelector('.lucide-check')).toBeNull()
    }

    function expectNoFailureShown() {
      expect(screen.queryByRole('alert')).toBeNull()
      expect(tooltipText()).not.toBe(COPY_FAILED_MESSAGE)
    }

    it('pins the message', () => {
      expect(COPY_FAILED_MESSAGE).toBe('Your browser blocked copying. Copy the highlighted text yourself.')
    })

    it('tries the older way after the Clipboard API refuses, and shows only the check mark when that works', async () => {
      execCommand.mockImplementation(() => true)
      const user = setupUserWithClipboard({ writeText: refuse })
      render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      await waitForCheck()
      expect(execCommand).toHaveBeenCalledTimes(1)
      expectNoFailureShown()
    })

    it.each<[string, { writeText: () => Promise<undefined> } | undefined, () => boolean]>([
      ['both ways refuse', { writeText: refuse }, () => false],
      ['the older way reports a failure on plain HTTP', undefined, () => false],
      ['the older way throws on plain HTTP', undefined, throwBlocked],
    ])('shows the message without hovering and no check mark when %s', async (_name, clipboard, older) => {
      execCommand.mockImplementation(older)
      const user = setupUserWithClipboard(clipboard)
      render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      await waitFor(expectFailureShown)
      expect(document.querySelectorAll('textarea').length).toBe(0)
      await user.unhover(button())
      expectFailureShown()
    })

    it.each([
      ['a code block', <CodeBlock title=".env" copyLabel=".env" text={'A=1\nB=2\n'} />, 'A=1\nB=2\n'],
      ['a command in a sentence', <CommandText text="Run `zpool status` on the node." />, 'zpool status'],
    ])('highlights the whole text of %s and nothing else', async (_name, ui, expected) => {
      const user = setupUserWithClipboard(undefined)
      render(ui)
      await user.click(button())
      await waitFor(expectFailureShown)
      expect(highlightedText()).toBe(expected)
    })

    it('goes back to the check mark alone when a second press works', async () => {
      const user = setupUserWithClipboard({ writeText: refuse })
      render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      await waitFor(expectFailureShown)

      let finish: () => void = () => undefined
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: (): Promise<void> => new Promise<void>((resolve) => { finish = resolve }) }, configurable: true })
      await user.click(button())
      expectNoFailureShown()
      act(() => finish())
      await waitForCheck()
      expectNoFailureShown()
    })

    it('ignores the result of an earlier press that ends after a later one', async () => {
      let refuseFirst: () => void = () => undefined
      const first = new Promise<void>((_resolve, reject) => { refuseFirst = () => reject(new Error('late')) })
      const user = setupUserWithClipboard({ writeText: mock(() => Promise.resolve()).mockImplementationOnce(() => first) })
      render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      await user.click(button())
      await waitForCheck()
      await act(async () => {
        refuseFirst()
        await first.catch(() => undefined)
      })
      await waitFor(() => expect(execCommand).toHaveBeenCalledTimes(1))
      expectNoFailureShown()
      expect(button().querySelector('.lucide-check')).not.toBeNull()
    })

    it('removes the message once the text is no longer highlighted', async () => {
      const user = setupUserWithClipboard(undefined)
      render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      await waitFor(expectFailureShown)
      act(() => {
        document.getSelection()?.removeAllRanges()
        document.dispatchEvent(new Event('selectionchange'))
      })
      expectNoFailureShown()
    })

    it('removes the message on Escape', async () => {
      const user = setupUserWithClipboard(undefined)
      render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      await waitFor(expectFailureShown)
      await user.keyboard('{Escape}')
      expectNoFailureShown()
    })

    it('does nothing more when it is gone before the copy ends', async () => {
      let refuseNow: () => void = () => undefined
      const pending = new Promise<void>((_resolve, reject) => { refuseNow = () => reject(new Error('refused')) })
      const user = setupUserWithClipboard({ writeText: () => pending })
      const { unmount } = render(<CodeBlock title=".env" copyLabel=".env" text="A=1" />)
      await user.click(button())
      unmount()
      refuseNow()
      await waitFor(() => expect(consoleError).toHaveBeenCalledTimes(1))
      expect(execCommand).not.toHaveBeenCalled()
      expect(highlightedText()).toBe('')
    })
  })
})
