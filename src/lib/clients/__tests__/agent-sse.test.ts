import { describe, expect, it } from 'bun:test';
import { parseAgentSseBlock } from '../agent-sse';

describe('parseAgentSseBlock', () => {
  it('parses plain data frames as message events', () => {
    expect(parseAgentSseBlock('data: {"text":"hi"}')).toEqual({ event: 'message', data: '{"text":"hi"}' });
  });

  it('parses named events and joins multi-line data', () => {
    expect(parseAgentSseBlock('event: error\ndata: {"message":\ndata: "gone"}')).toEqual({
      event: 'error',
      data: '{"message":\n"gone"}',
    });
  });

  it('ignores comment lines', () => {
    expect(parseAgentSseBlock(': keepalive\ndata: 1')).toEqual({ event: 'message', data: '1' });
  });
});
