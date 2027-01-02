export interface AgentSseEvent {
  event: string;
  data: string;
}

/** Yields every frame, also the agent's keepalive comments, which arrive as a `message` without data. */
export async function* readAgentSse(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentSseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        yield parseAgentSseBlock(block);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function parseAgentSseBlock(block: string): AgentSseEvent {
  let eventName = 'message';
  const dataParts: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':') || line === '') continue;
    if (line.startsWith('event:')) {
      eventName = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      dataParts.push(line.slice('data:'.length).trimStart());
    }
  }
  return { event: eventName, data: dataParts.join('\n') };
}
