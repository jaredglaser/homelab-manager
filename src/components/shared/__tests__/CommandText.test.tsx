import { describe, expect, it } from 'bun:test'
import { render, screen } from '@testing-library/react'
import { CommandText } from '../CommandText'

describe('CommandText', () => {
  it('shows each marked command as code with its own copy button, and the sentence around it as text', () => {
    const { container } = render(<p><CommandText text="Run `ssh-keygen -A` on the node, then `zpool status`." /></p>)
    expect(container.textContent).toBe('Run ssh-keygen -A on the node, then zpool status.')
    expect([...container.querySelectorAll('code')].map((code) => code.textContent)).toEqual(['ssh-keygen -A', 'zpool status'])
    expect(screen.getByLabelText('Copy ssh-keygen -A')).toBeDefined()
    expect(screen.getByLabelText('Copy zpool status')).toBeDefined()
  })

  it('leaves out the copy buttons where the text only names something', () => {
    const { container } = render(<CommandText text="Check `OIDC_ISSUER_URL`." copyable={false} />)
    expect(container.querySelector('code')?.textContent).toBe('OIDC_ISSUER_URL')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders as one element, so a grid parent such as an alert keeps the sentence in one line of text', () => {
    const { container } = render(<p><CommandText text="Check `zpool status` on the node." /></p>)
    expect(container.querySelector('p')?.childNodes).toHaveLength(1)
  })

  it('leaves text without a command unchanged', () => {
    const { container } = render(<p><CommandText text="Waiting for the host key to be confirmed." /></p>)
    expect(container.textContent).toBe('Waiting for the host key to be confirmed.')
    expect(container.querySelector('code')).toBeNull()
  })
})
