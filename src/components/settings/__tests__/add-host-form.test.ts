import { describe, expect, it } from 'bun:test'
import {
  firstContactAgentUrl,
  hostNameStepSchema,
  verifyStepSchema,
  type HostNameStepValues,
  type VerifyStepValues,
} from '@/components/settings/add-host-form'
import { rotateHostTlsSchema } from '@/data/hosts/schemas'

function messagesOf(result: { error?: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } }): Record<string, string> {
  const messages: Record<string, string> = {}
  for (const issue of result.error?.issues ?? []) messages[String(issue.path[0])] ??= issue.message
  return messages
}

const hostName = (overrides: Partial<HostNameStepValues>) =>
  messagesOf(hostNameStepSchema.safeParse({ name: 'dev-box', ...overrides }))
const verify = (overrides: Partial<VerifyStepValues>) =>
  messagesOf(verifyStepSchema.safeParse({ agentHost: '192.168.1.10', agentPort: '9090', ...overrides }))

describe('the Add Host step schemas', () => {
  it('accepts a complete Docker host', () => {
    expect(hostName({})).toEqual({})
    expect(verify({})).toEqual({})
  })

  it.each([
    ['', 'Enter a name for this host.'],
    ['   ', 'Enter a name for this host.'],
    ['my host', 'Use only letters, numbers, hyphens and underscores. Spaces are not allowed.'],
    ['nas.local', 'Use only letters, numbers, hyphens and underscores. Spaces are not allowed.'],
    ['x'.repeat(101), 'Use 100 characters or fewer.'],
  ])('rejects the host name %p', (name, message) => {
    expect(hostName({ name })).toEqual({ name: message })
  })

  it('ignores spaces around an otherwise valid host name', () => {
    expect(hostName({ name: '  dev-box ' })).toEqual({})
  })

  it.each(['\n', '\t', '\r\n'])('trims a pasted trailing %p before checking the name and the agent host', (tail) => {
    expect(hostName({ name: `dev-box${tail}` })).toEqual({})
    expect(verify({ agentHost: `192.168.1.10${tail}` })).toEqual({})
  })

  it('checks what is left after trimming', () => {
    expect(hostName({ name: 'my host\n' })).toEqual({ name: 'Use only letters, numbers, hyphens and underscores. Spaces are not allowed.' })
  })

  it.each([
    ['', 'Enter the host name or IP address of the agent.'],
    ['http://nas.local', 'Enter only a host name or IP address, without http:// or a port.'],
    ['nas.local:9090', 'Enter only a host name or IP address, without http:// or a port.'],
    ['my nas', 'Enter only a host name or IP address, without http:// or a port.'],
    ['256.256.256.256', 'This is not a valid host name or IP address.'],
    ['1.2.3.4.5', 'This is not a valid host name or IP address.'],
  ])('rejects the agent host %p', (agentHost, message) => {
    expect(verify({ agentHost })).toEqual({ agentHost: message })
  })

  it.each(['nas.local', '192.168.1.10', '[fe80::1]'])('accepts the agent host %p', (agentHost) => {
    expect(verify({ agentHost })).toEqual({})
  })

  it.each(['', '0', '65536', '9090.5', 'abc'])('rejects the port %p', (agentPort) => {
    expect(verify({ agentPort })).toEqual({ agentPort: 'Enter a port from 1 to 65535.' })
  })

  it('judges the agent host the same whatever the port field holds', () => {
    expect(verify({ agentHost: '256.256.256.256', agentPort: 'abc' }).agentHost).toBe('This is not a valid host name or IP address.')
  })

  it.each(['nas.local', '192.168.1.10', '[fe80::1]'])('composes a first-contact URL the server accepts for %p', (agentHost) => {
    const agentUrl = firstContactAgentUrl({ agentHost: ` ${agentHost} `, agentPort: ' 9090 ' })
    expect(agentUrl).toBe(`http://${agentHost}:9090`)
    expect(rotateHostTlsSchema.safeParse({ hostId: 1, agentUrl }).success).toBe(true)
  })
})
