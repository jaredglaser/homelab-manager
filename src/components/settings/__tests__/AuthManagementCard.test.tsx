import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test'
import { render, screen, waitFor, within, act } from '@testing-library/react'
import { setupUser, activateWithKey, type TestUser } from '@/lib/test/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// Mock server functions before importing the component
mockModule<typeof import('@/data/auth.functions')>('@/data/auth.functions', (real) => ({ ...real, 
  listUsers: mock(() => Promise.resolve([])),
  listSessions: mock(() => Promise.resolve([])),
  revokeSession: mock(() => Promise.resolve()),
  revokeAllUserSessions: mock(() => Promise.resolve()),
  getSession: mock(() => Promise.resolve(null)),
  getRoleMapping: mock(() => Promise.resolve({ admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' })),
}))

mockModule<typeof import('@/data/git-tokens.functions')>('@/data/git-tokens.functions', (real) => ({ ...real, 
  listGitTokens: mock(() => Promise.resolve([])),
  createGitToken: mock(() => Promise.resolve({ token: 'test-token-abc123' })),
  revokeGitToken: mock(() => Promise.resolve()),
}))

import { AuthManagementCard, GenerateTokenDialog } from '@/components/settings/AuthManagementCard'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'
import { mockModule } from '@/lib/test/mock-module';

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
}

function renderCard() {
  const queryClient = makeQueryClient()
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthManagementCard />
    </QueryClientProvider>
  )
}

const mockUsers = [
  {
    id: 1,
    oidcSubject: 'sub1',
    email: 'alice@example.com',
    name: 'Alice',
    role: 'admin' as const,
    oidcGroups: ['homelab-admins'],
    lastLogin: new Date('2024-01-15T10:00:00.000Z'),
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    updatedAt: new Date('2024-01-15T10:00:00.000Z'),
  },
  {
    id: 2,
    oidcSubject: 'sub2',
    email: 'bob@example.com',
    name: 'Bob',
    role: 'viewer' as const,
    oidcGroups: ['homelab-viewers'],
    lastLogin: new Date('2024-02-01T08:00:00.000Z'),
    createdAt: new Date('2024-01-10T00:00:00.000Z'),
    updatedAt: new Date('2024-02-01T08:00:00.000Z'),
  },
]

const mockSessions = [
  {
    id: 'session-abc',
    userId: 1,
    encryptedOidc: null,
    ipAddress: '192.168.1.1',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
    createdAt: new Date('2024-01-15T10:00:00.000Z'),
    userName: 'Alice',
    userEmail: 'alice@example.com',
  },
]

const mockTokens = [
  {
    id: 1,
    userId: 1,
    label: 'CI deploy key',
    lastUsedAt: new Date('2024-02-10T12:00:00.000Z'),
    createdAt: new Date('2024-01-20T09:00:00.000Z'),
    userName: 'Alice',
    userEmail: 'alice@example.com',
  },
]

describe('AuthManagementCard', () => {
  beforeEach(() => {
    const authFns = require('@/data/auth.functions') as {
      listUsers: ReturnType<typeof mock>
      listSessions: ReturnType<typeof mock>
      revokeSession: ReturnType<typeof mock>
      revokeAllUserSessions: ReturnType<typeof mock>
      getRoleMapping: ReturnType<typeof mock>
    }
    const gitFns = require('@/data/git-tokens.functions') as {
      listGitTokens: ReturnType<typeof mock>
      createGitToken: ReturnType<typeof mock>
      revokeGitToken: ReturnType<typeof mock>
    }
    for (const fn of [authFns.listUsers, authFns.listSessions, authFns.revokeSession, authFns.revokeAllUserSessions, authFns.getRoleMapping, gitFns.listGitTokens, gitFns.createGitToken, gitFns.revokeGitToken]) fn.mockClear()
    authFns.listUsers.mockImplementation(() => Promise.resolve([]))
    authFns.listSessions.mockImplementation(() => Promise.resolve([]))
    authFns.revokeSession.mockImplementation(() => Promise.resolve())
    authFns.revokeAllUserSessions.mockImplementation(() => Promise.resolve())
    authFns.getRoleMapping.mockImplementation(() => Promise.resolve({ admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' }))
    gitFns.listGitTokens.mockImplementation(() => Promise.resolve([]))
    gitFns.createGitToken.mockImplementation(() => Promise.resolve({ token: 'test-token-abc123' }))
    gitFns.revokeGitToken.mockImplementation(() => Promise.resolve())
  })

  describe('card structure', () => {
    it('renders card heading', () => {
      renderCard()
      expect(screen.getByText('Auth Management')).toBeDefined()
    })
  })

  describe('role mapping panel', () => {
    it('renders role mapping table headers', () => {
      renderCard()
      expect(screen.getByText('Role')).toBeDefined()
      expect(screen.getByText('OIDC Group')).toBeDefined()
    })

    it('renders all three roles', () => {
      renderCard()
      expect(screen.getByText('Admin')).toBeDefined()
      expect(screen.getByText('Operator')).toBeDefined()
      expect(screen.getByText('Viewer')).toBeDefined()
    })

    it('renders ? icon button for role mapping info', () => {
      renderCard()
      expect(screen.getByLabelText('Role mapping info')).toBeDefined()
    })

    it('renders the role-mapping info button', async () => {
      renderCard()
      const btn = screen.getByLabelText('Role mapping info')
      expect(btn).toBeDefined()
    })

    it('renders default group names when env vars not set', async () => {
      renderCard()
      await waitFor(() => {
        expect(screen.getByText('homelab-admins')).toBeDefined()
        expect(screen.getByText('homelab-operators')).toBeDefined()
        expect(screen.getByText('homelab-viewers')).toBeDefined()
      })
    })
  })

  describe('users table', () => {
    it('renders users table heading', () => {
      renderCard()
      expect(screen.getByText('Users')).toBeDefined()
    })

    it('renders users table column headers after load', async () => {
      renderCard()
      await waitFor(() => {
        expect(screen.getByText('Name')).toBeDefined()
        expect(screen.getByText('Email')).toBeDefined()
        expect(screen.getByText('Last Login')).toBeDefined()
      })
    })

    it('renders user rows when data is loaded', async () => {
      const authFns = require('@/data/auth.functions') as { listUsers: ReturnType<typeof mock> }
      authFns.listUsers.mockImplementation(() => Promise.resolve(mockUsers))

      renderCard()
      await waitFor(() => {
        expect(screen.getByText('Alice')).toBeDefined()
        expect(screen.getByText('alice@example.com')).toBeDefined()
      })
    })

    it('renders lastLogin date for users (not the fallback dash)', async () => {
      const authFns = require('@/data/auth.functions') as { listUsers: ReturnType<typeof mock> }
      authFns.listUsers.mockImplementation(() => Promise.resolve(mockUsers))

      renderCard()
      await waitFor(() => {
        const emailCell = screen.getByText('alice@example.com')
        const row = emailCell.closest('tr')
        const lastLoginCell = row?.querySelectorAll('td')[3]
        expect(lastLoginCell?.textContent).not.toBe('—')
        expect(lastLoginCell?.textContent?.length).toBeGreaterThan(0)
      })
    })

    it('shows empty state when no users', async () => {
      renderCard()
      await waitFor(() => expect(screen.getByText('No users found.')).toBeDefined())
    })
  })

  describe('sessions table', () => {
    it('renders sessions table heading', () => {
      renderCard()
      expect(screen.getByText('Active Sessions')).toBeDefined()
    })

    it('renders role change info banner', () => {
      renderCard()
      expect(screen.getByText(/Role changes in your OIDC provider take effect on next login/)).toBeDefined()
    })

    it('renders revoke session button when sessions exist', async () => {
      const authFns = require('@/data/auth.functions') as { listSessions: ReturnType<typeof mock> }
      authFns.listSessions.mockImplementation(() => Promise.resolve(mockSessions))

      renderCard()
      await waitFor(() => {
        const revokeButtons = screen.getAllByLabelText('Revoke session')
        expect(revokeButtons.length).toBeGreaterThanOrEqual(1)
      })
    })

    it('renders Revoke All Sessions button per user group', async () => {
      const authFns = require('@/data/auth.functions') as { listSessions: ReturnType<typeof mock> }
      authFns.listSessions.mockImplementation(() => Promise.resolve(mockSessions))

      renderCard()
      await waitFor(() => expect(screen.getByText('Revoke All Sessions')).toBeDefined())
    })

    it('renders IP Address column header', async () => {
      const authFns = require('@/data/auth.functions') as { listSessions: ReturnType<typeof mock> }
      authFns.listSessions.mockImplementation(() => Promise.resolve(mockSessions))

      renderCard()
      await waitFor(() => expect(screen.getByText('IP Address')).toBeDefined())
    })

    it('shows empty state when no sessions', async () => {
      renderCard()
      await waitFor(() => expect(screen.getByText('No active sessions.')).toBeDefined())
    })
  })

  describe('session revocation', () => {
    const sessionsForTwoUsers = [
      { ...mockSessions[0], id: 'session-carol', userId: 3, userName: 'Carol', userEmail: 'carol@example.com' },
      { ...mockSessions[0], id: 'session-dave', userId: 7, userName: 'Dave', userEmail: 'dave@example.com' },
    ]

    function authFns() {
      return require('@/data/auth.functions') as {
        listSessions: ReturnType<typeof mock>
        revokeSession: ReturnType<typeof mock>
        revokeAllUserSessions: ReturnType<typeof mock>
      }
    }

    it('revokes one session by its id', async () => {
      const user = setupUser()
      authFns().listSessions.mockImplementation(() => Promise.resolve(sessionsForTwoUsers))
      renderCard()
      const buttons = await screen.findAllByLabelText('Revoke session')
      await user.click(buttons[1])
      await waitFor(() => expect(authFns().revokeSession).toHaveBeenCalledTimes(1))
      expect(authFns().revokeSession).toHaveBeenCalledWith({ data: { sessionId: 'session-dave' } })
    })

    it('revokes every session of the chosen user by user id', async () => {
      const user = setupUser()
      authFns().listSessions.mockImplementation(() => Promise.resolve(sessionsForTwoUsers))
      renderCard()
      await user.click(await screen.findByLabelText('Revoke all sessions for Dave'))
      await waitFor(() => expect(authFns().revokeAllUserSessions).toHaveBeenCalledTimes(1))
      expect(authFns().revokeAllUserSessions).toHaveBeenCalledWith({ data: { userId: 7 } })
    })

    it('refreshes the session list after a revocation', async () => {
      const user = setupUser()
      authFns().listSessions.mockImplementationOnce(() => Promise.resolve(sessionsForTwoUsers))
      authFns().listSessions.mockImplementation(() => Promise.resolve([sessionsForTwoUsers[1]]))
      renderCard()
      await user.click((await screen.findAllByLabelText('Revoke session'))[0])
      await waitFor(() => expect(screen.queryAllByLabelText('Revoke all sessions for Carol').length).toBe(0))
      expect(screen.getAllByLabelText('Revoke session').length).toBe(1)
      expect(screen.getByLabelText('Revoke all sessions for Dave')).toBeDefined()
    })

    it('refreshes the session list after Revoke All Sessions', async () => {
      const user = setupUser()
      authFns().listSessions.mockImplementationOnce(() => Promise.resolve(sessionsForTwoUsers))
      authFns().listSessions.mockImplementation(() => Promise.resolve([sessionsForTwoUsers[0]]))
      renderCard()
      await user.click(await screen.findByLabelText('Revoke all sessions for Dave'))
      await waitFor(() => expect(screen.queryAllByLabelText('Revoke all sessions for Dave').length).toBe(0))
      expect(screen.getAllByLabelText('Revoke session').length).toBe(1)
      expect(screen.getByLabelText('Revoke all sessions for Carol')).toBeDefined()
    })

    it('disables every revoke button while a revocation is running', async () => {
      const user = setupUser()
      authFns().listSessions.mockImplementation(() => Promise.resolve(sessionsForTwoUsers))
      authFns().revokeSession.mockImplementation(() => new Promise<never>(() => undefined))
      renderCard()
      const buttons = await screen.findAllByLabelText('Revoke session')
      await user.click(buttons[0])
      await waitFor(() => {
        for (const button of screen.getAllByLabelText('Revoke session')) expect(button.hasAttribute('disabled')).toBe(true)
      })
    })

    it('disables every Revoke All button while a bulk revocation is running', async () => {
      const user = setupUser()
      authFns().listSessions.mockImplementation(() => Promise.resolve(sessionsForTwoUsers))
      authFns().revokeAllUserSessions.mockImplementation(() => new Promise<never>(() => undefined))
      renderCard()
      await user.click(await screen.findByLabelText('Revoke all sessions for Carol'))
      await waitFor(() => {
        expect(screen.getByLabelText('Revoke all sessions for Carol').hasAttribute('disabled')).toBe(true)
        expect(screen.getByLabelText('Revoke all sessions for Dave').hasAttribute('disabled')).toBe(true)
      })
    })
  })

  describe('git token generation', () => {
    function gitFns() {
      return require('@/data/git-tokens.functions') as {
        listGitTokens: ReturnType<typeof mock>
        createGitToken: ReturnType<typeof mock>
        revokeGitToken: ReturnType<typeof mock>
      }
    }
    const generateButton = () => screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement
    const backdrop = () => document.querySelector('[data-slot="dialog-backdrop"]')!

    async function openDialog(user: TestUser) {
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      expect(screen.getByText('Generate Git Token')).toBeDefined()
    }

    it('sends the label trimmed', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), '  My token  ')
      await user.click(generateButton())
      await waitFor(() => expect(gitFns().createGitToken).toHaveBeenCalledTimes(1))
      expect(gitFns().createGitToken).toHaveBeenCalledWith({ data: { label: 'My token' } })
    })

    it('keeps Generate on for an empty or whitespace-only label, and pressing it asks for a label and sends nothing', async () => {
      const user = setupUser()
      await openDialog(user)
      expect(generateButton().disabled).toBe(false)
      await user.click(generateButton())
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a label for this token.')
      expect(document.activeElement).toBe(screen.getByLabelText('Token label'))
      await user.type(screen.getByLabelText('Token label'), '   ')
      await user.click(generateButton())
      expect(gitFns().createGitToken).not.toHaveBeenCalled()
      expect(screen.getByRole('alert').textContent).toBe('Enter a label for this token.')
    })

    it('clears the message from Generate as a label is typed, without leaving the field', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.click(generateButton())
      await screen.findByRole('alert')
      const input = screen.getByLabelText('Token label')
      await user.type(input, 'ci')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(document.activeElement).toBe(input)
    })

    it('runs the same check for Enter in the label field', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), '  {Enter}')
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a label for this token.')
      expect(gitFns().createGitToken).not.toHaveBeenCalled()
      await user.type(screen.getByLabelText('Token label'), 'ci{Enter}')
      await waitFor(() => expect(gitFns().createGitToken).toHaveBeenCalledWith({ data: { label: 'ci' } }))
    })

    it('puts a label the server rejected under the field and clears it when the label is edited', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
      gitFns().createGitToken.mockImplementationOnce(() => Promise.reject(new TaggedServerError('invalid_input', 'server copy', 'label')))
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'ci')
      await user.click(generateButton())
      expect((await screen.findByRole('alert')).textContent).toBe('The value for "Label" was not accepted. Check it and try again.')
      expect(screen.getByLabelText('Token label').getAttribute('aria-invalid')).toBe('true')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Token label')))
      await user.type(screen.getByLabelText('Token label'), '2')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      errorSpy.mockRestore()
    })

    it('explains a label longer than the server allows and sends nothing', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.click(screen.getByLabelText('Token label'))
      await user.paste('x'.repeat(101))
      await user.tab()
      expect((await screen.findByText('Use 100 characters or fewer.')).getAttribute('role')).toBe('alert')
      expect(screen.getByLabelText('Token label').getAttribute('aria-invalid')).toBe('true')
      await user.click(generateButton())
      expect(gitFns().createGitToken).not.toHaveBeenCalled()
    })

    it('says so when the token could not be generated, without the server text', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
      gitFns().createGitToken.mockImplementationOnce(() => Promise.reject(new Error('relation "git_tokens" does not exist')))
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      expect(await screen.findByText('The token could not be generated. Try again.')).toBeDefined()
      expect(screen.queryByText(/git_tokens/)).toBeNull()
      expect(screen.getByLabelText<HTMLInputElement>('Token label').value).toBe('My token')
      errorSpy.mockRestore()
    })

    it('locks the dialog while the token is being generated', async () => {
      const user = setupUser()
      gitFns().createGitToken.mockImplementation(() => new Promise<never>(() => undefined))
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Token label').disabled).toBe(true))
      const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
      expect(cancelBtn.hasAttribute('disabled')).toBe(true)
      expect(screen.queryAllByRole('button', { name: 'Generate' }).length).toBe(0)
      const spinnerBtn = within(screen.getByRole('dialog')).getAllByRole('button').find((b) => b !== cancelBtn)!
      expect(spinnerBtn.hasAttribute('disabled')).toBe(true)
      await user.click(spinnerBtn)
      expect(gitFns().createGitToken).toHaveBeenCalledTimes(1)
    })

    it('shows the same refused label again after an attempt in between succeeded', async () => {
      const user = setupUser()
      const refusal: ServerFailureCopy = { message: 'The value for "Label" was not accepted. Check it and try again.', field: 'label' }
      const onGenerate = mock(() => Promise.resolve<ServerFailureCopy | null>(refusal))
      render(<GenerateTokenDialog open onClose={() => undefined} onGenerate={onGenerate} isGenerating={false} newToken={null} />)
      await user.type(screen.getByLabelText('Token label'), 'ci')
      await user.click(screen.getByRole('button', { name: 'Generate' }))
      await screen.findByRole('alert')
      onGenerate.mockImplementation(() => Promise.resolve(null))
      await user.click(screen.getByRole('button', { name: 'Generate' }))
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      onGenerate.mockImplementation(() => Promise.resolve(refusal))
      await user.click(screen.getByRole('button', { name: 'Generate' }))
      expect((await screen.findByRole('alert')).textContent).toBe(refusal.message)
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Token label')))
      expect(onGenerate).toHaveBeenCalledTimes(3)
    })

    it('sends one request when Generate is pressed twice before the first settles, while the parent has not yet marked it busy', async () => {
      const user = setupUser()
      const onGenerate = mock(() => new Promise<ServerFailureCopy | null>(() => undefined))
      render(<GenerateTokenDialog open onClose={() => undefined} onGenerate={onGenerate} isGenerating={false} newToken={null} />)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      const generate = screen.getByRole('button', { name: 'Generate' })
      await user.click(generate)
      await user.click(generate)
      expect(onGenerate).toHaveBeenCalledTimes(1)
    })

    it('stays open on Escape while the token is being generated', async () => {
      const user = setupUser()
      gitFns().createGitToken.mockImplementation(() => new Promise<never>(() => undefined))
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Token label').disabled).toBe(true))

      await user.keyboard('{Escape}')

      expect(screen.queryAllByRole('dialog').length).toBe(1)
      expect(screen.getByLabelText<HTMLInputElement>('Token label').value).toBe('My token')
    })

    it('closes with Escape again after the generation fails', async () => {
      const user = setupUser()
      let fail: () => void = () => undefined
      gitFns().createGitToken.mockImplementation(() => new Promise<never>((_resolve, reject) => { fail = () => reject(new Error('token store down')) }))
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Token label').disabled).toBe(true))
      await user.keyboard('{Escape}')
      expect(screen.queryAllByRole('dialog').length).toBe(1)

      act(() => fail())
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Token label').disabled).toBe(false))
      await user.keyboard('{Escape}')

      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
    })

    it('copies the new token from the dialog', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      await user.click(await screen.findByLabelText('Copy token'))
      expect(await navigator.clipboard.readText()).toBe('test-token-abc123')
    })

    it('closes with Done, forgets the token and reopens on an empty form', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      await screen.findByText('test-token-abc123')

      await user.click(screen.getByRole('button', { name: 'Done' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
      expect(screen.queryAllByText('test-token-abc123').length).toBe(0)

      await user.click(screen.getByText('Generate Token'))
      expect(screen.getByText('Generate Git Token')).toBeDefined()
      expect(screen.getByLabelText<HTMLInputElement>('Token label').value).toBe('')
      expect(screen.queryAllByText('test-token-abc123').length).toBe(0)
    })

    it('keeps the new token shown on Escape and on a click beside the dialog', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await user.click(generateButton())
      await screen.findByText('test-token-abc123')

      await user.keyboard('{Escape}')
      expect(screen.getByRole('dialog').textContent).toContain('test-token-abc123')

      await user.click(backdrop())
      expect(screen.getByRole('dialog').textContent).toContain('test-token-abc123')
    })

    it('closes with a click beside the dialog before a token exists', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.click(backdrop())
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
    })

    it('closes with Escape and starts the next dialog with an empty label', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'draft label')
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
      await user.click(screen.getByText('Generate Token'))
      expect(screen.getByLabelText<HTMLInputElement>('Token label').value).toBe('')
    })

    it('closes with Cancel and starts the next dialog with an empty label', async () => {
      const user = setupUser()
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'draft label')
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
      await user.click(screen.getByText('Generate Token'))
      expect(screen.getByLabelText<HTMLInputElement>('Token label').value).toBe('')
    })

    it('shows the new token in the list after generating', async () => {
      const user = setupUser()
      gitFns().listGitTokens.mockImplementationOnce(() => Promise.resolve([]))
      gitFns().listGitTokens.mockImplementation(() => Promise.resolve([{ ...mockTokens[0], id: 4, label: 'Fresh label' }]))
      await openDialog(user)
      await user.type(screen.getByLabelText('Token label'), 'Fresh label')
      await user.click(generateButton())
      await screen.findByText('test-token-abc123')
      await waitFor(() => expect(screen.getAllByText('Fresh label').length).toBe(1))
    })

    it('revokes the chosen token by id, closes the confirmation and refreshes the list', async () => {
      const user = setupUser()
      gitFns().listGitTokens.mockImplementationOnce(() =>
        Promise.resolve([mockTokens[0], { ...mockTokens[0], id: 9, label: 'Backup key' }]),
      )
      gitFns().listGitTokens.mockImplementation(() => Promise.resolve([mockTokens[0]]))
      renderCard()
      await user.click((await screen.findAllByLabelText('Revoke token'))[1])
      expect(within(screen.getByRole('alertdialog')).getByText('Revoke "Backup key"? Applications using it will lose access. This cannot be undone.')).toBeDefined()
      expect(within(screen.getByRole('alertdialog')).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Revoke'])
      await user.click(screen.getByRole('button', { name: 'Revoke' }))
      await waitFor(() => expect(gitFns().revokeGitToken).toHaveBeenCalledTimes(1))
      expect(gitFns().revokeGitToken).toHaveBeenCalledWith({ data: { tokenId: 9 } })
      await waitFor(() => expect(screen.queryAllByText('Backup key').length).toBe(0))
      expect(screen.getAllByText('CI deploy key').length).toBe(1)
      await waitFor(() => expect(screen.queryAllByRole('alertdialog').length).toBe(0))
    })

    it('disables the revoke button of every token while a revocation is running', async () => {
      const user = setupUser()
      gitFns().listGitTokens.mockImplementation(() => Promise.resolve(mockTokens))
      gitFns().revokeGitToken.mockImplementation(() => new Promise<never>(() => undefined))
      renderCard()
      await user.click(await screen.findByLabelText('Revoke token'))
      await user.click(screen.getByRole('button', { name: 'Revoke' }))
      await waitFor(() => expect(gitFns().revokeGitToken).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.getByLabelText('Revoke token').hasAttribute('disabled')).toBe(true))
    })
  })

  describe('error states', () => {
    it('shows error alert when users fail to load', async () => {
      const authFns = require('@/data/auth.functions') as { listUsers: ReturnType<typeof mock> }
      authFns.listUsers.mockImplementation(() => Promise.reject(new Error('Network error')))
      renderCard()
      await waitFor(() => expect(screen.getByText(/Failed to load users/)).toBeDefined())
    })

    it('shows error alert when sessions fail to load', async () => {
      const authFns = require('@/data/auth.functions') as { listSessions: ReturnType<typeof mock> }
      authFns.listSessions.mockImplementation(() => Promise.reject(new Error('Network error')))
      renderCard()
      await waitFor(() => expect(screen.getByText(/Failed to load sessions/)).toBeDefined())
    })

    it('shows error alert when git tokens fail to load', async () => {
      const gitFns = require('@/data/git-tokens.functions') as { listGitTokens: ReturnType<typeof mock> }
      gitFns.listGitTokens.mockImplementation(() => Promise.reject(new Error('Network error')))
      renderCard()
      await waitFor(() => expect(screen.getByText(/Failed to load tokens/)).toBeDefined())
    })
  })

  describe('git tokens section', () => {
    it('renders git tokens heading', () => {
      renderCard()
      expect(screen.getByText('Git Tokens')).toBeDefined()
    })

    it('renders git tokens table column headers', async () => {
      renderCard()
      await waitFor(() => {
        expect(screen.getByText('Label')).toBeDefined()
        expect(screen.getByText('Last Used')).toBeDefined()
      })
    })

    it('renders Generate Token button', () => {
      renderCard()
      expect(screen.getByText('Generate Token')).toBeDefined()
    })

    it('renders token rows when data is loaded', async () => {
      const gitFns = require('@/data/git-tokens.functions') as { listGitTokens: ReturnType<typeof mock> }
      gitFns.listGitTokens.mockImplementation(() => Promise.resolve(mockTokens))

      renderCard()
      await waitFor(() => expect(screen.getByText('CI deploy key')).toBeDefined())
    })

    it('renders revoke token button for each token', async () => {
      const gitFns = require('@/data/git-tokens.functions') as { listGitTokens: ReturnType<typeof mock> }
      gitFns.listGitTokens.mockImplementation(() => Promise.resolve(mockTokens))

      renderCard()
      await waitFor(() => {
        const revokeButtons = screen.getAllByLabelText('Revoke token')
        expect(revokeButtons.length).toBeGreaterThanOrEqual(1)
      })
    })

    it('revokes a token only after confirmation', async () => {
      const user = setupUser()
      const gitFns = require('@/data/git-tokens.functions') as {
        listGitTokens: ReturnType<typeof mock>
        revokeGitToken: ReturnType<typeof mock>
      }
      gitFns.listGitTokens.mockImplementation(() => Promise.resolve([mockTokens[0]]))
      gitFns.revokeGitToken.mockImplementation(() => Promise.resolve())

      renderCard()
      await waitFor(() => expect(screen.getByLabelText('Revoke token')).toBeDefined())

      await user.click(screen.getByLabelText('Revoke token'))
      expect(screen.getByText('Revoke "CI deploy key"? Applications using it will lose access. This cannot be undone.')).toBeDefined()
      expect(gitFns.revokeGitToken).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(gitFns.revokeGitToken).not.toHaveBeenCalled()

      await user.click(screen.getByLabelText('Revoke token'))
      await user.click(screen.getByRole('button', { name: 'Revoke' }))
      await waitFor(() => expect(gitFns.revokeGitToken).toHaveBeenCalledWith({ data: { tokenId: 1 } }))
    })

    it('revokes a token only after confirmation from the keyboard', async () => {
      const user = setupUser()
      const gitFns = require('@/data/git-tokens.functions') as {
        listGitTokens: ReturnType<typeof mock>
        revokeGitToken: ReturnType<typeof mock>
      }
      gitFns.listGitTokens.mockImplementation(() => Promise.resolve([mockTokens[0]]))
      gitFns.revokeGitToken.mockImplementation(() => Promise.resolve())

      renderCard()
      await waitFor(() => expect(screen.getByLabelText('Revoke token')).toBeDefined())

      await activateWithKey(user, screen.getByLabelText('Revoke token'), '{Enter}')
      expect(screen.getByText('Revoke "CI deploy key"? Applications using it will lose access. This cannot be undone.')).toBeDefined()

      await activateWithKey(user, screen.getByRole('button', { name: 'Cancel' }), ' ')
      expect(gitFns.revokeGitToken).not.toHaveBeenCalled()

      await activateWithKey(user, screen.getByLabelText('Revoke token'), ' ')
      await activateWithKey(user, screen.getByRole('button', { name: 'Revoke' }), '{Enter}')
      await waitFor(() => expect(gitFns.revokeGitToken).toHaveBeenCalledWith({ data: { tokenId: 1 } }))
    })

    it('opens generate token dialog when Generate Token is clicked', async () => {
      const user = setupUser()
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      expect(screen.getByText('Generate Git Token')).toBeDefined()
    })

    it('opens generate token dialog when Generate Token is activated from the keyboard', async () => {
      const user = setupUser()
      renderCard()
      await activateWithKey(user, screen.getByRole('button', { name: 'Generate Token' }), '{Enter}')
      expect(screen.getByText('Generate Git Token')).toBeDefined()
    })

    it('generate token dialog has label input', async () => {
      const user = setupUser()
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      expect(screen.getByLabelText('Token label')).toBeDefined()
    })

    it('shows generated token after generation with warning', async () => {
      const user = setupUser()
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      const labelInput = screen.getByLabelText('Token label')
      await user.type(labelInput, 'My token')
      await user.click(screen.getByRole('button', { name: 'Generate' }))

      await waitFor(() => {
        expect(screen.getByText('Copy this token now. It will not be shown again.')).toBeDefined()
        expect(screen.getByText('test-token-abc123')).toBeDefined()
        expect(screen.getByLabelText('Copy token')).toBeDefined()
      })
    })

    it('generates a token when Generate is activated from the keyboard', async () => {
      const user = setupUser()
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      await user.type(screen.getByLabelText('Token label'), 'My token')
      await activateWithKey(user, screen.getByRole('button', { name: 'Generate' }), ' ')
      await waitFor(() => expect(screen.getByText('test-token-abc123')).toBeDefined())
    })

    it('closes the generate dialog when Cancel is activated from the keyboard', async () => {
      const user = setupUser()
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      await activateWithKey(user, screen.getByRole('button', { name: 'Cancel' }), '{Enter}')
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
    })

    it('Cancel resets the label before the dialog reopens', async () => {
      const user = setupUser()
      renderCard()
      await user.click(screen.getByText('Generate Token'))
      await user.type(screen.getByLabelText('Token label'), 'my label')

      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))

      await user.click(screen.getByText('Generate Token'))
      expect((screen.getByLabelText('Token label') as HTMLInputElement).value).toBe('')
    })
  })
})
