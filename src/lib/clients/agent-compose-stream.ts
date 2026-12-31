import { zComposeFrames, type ComposeResultFrame } from '@homelab-manager/agent/types/protocol';
import { isAgentRouteFailureCode, type AgentStackResponse } from '@homelab-manager/agent/types';
import { agentRouteFailureMessage } from '@homelab-manager/agent/lib/error-body';
import { describeMismatch, parseJson, type AgentReply } from '@/lib/clients/agent-http';
import { readAgentSse } from '@/lib/clients/agent-sse';

/** The agent sends something every 5 seconds, so a longer silence means that the connection is gone. */
export const COMPOSE_STREAM_SILENCE_MS = 60_000;
const CHECK_SILENCE_EVERY_MS = 5_000;

export type ComposeStreamReply = AgentReply<AgentStackResponse> | { ok: false; lost: string };

export function isEventStream(response: Response): boolean {
  return response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') ?? false;
}

/** Follows a run until the agent reports its result, however long that takes. `closeConnection` ends the request when the agent goes silent. */
export async function followComposeRun(body: ReadableStream<Uint8Array>, closeConnection: () => void): Promise<ComposeStreamReply> {
  const lines: string[] = [];
  let heardAt = Date.now();
  const isSilent = () => Date.now() - heardAt >= COMPOSE_STREAM_SILENCE_MS;
  const watch = setInterval(() => {
    if (isSilent()) closeConnection();
  }, CHECK_SILENCE_EVERY_MS);
  try {
    for await (const { event, data } of readAgentSse(body)) {
      heardAt = Date.now();
      if (event === 'line') {
        const line = zComposeFrames.line.safeParse(parseJson(data));
        if (line.success) lines.push(line.data.text);
      } else if (event === 'result') {
        const result = zComposeFrames.result.safeParse(parseJson(data));
        return result.success
          ? { ok: true, data: toStackResponse(lines, result.data) }
          : { ok: false, problem: describeMismatch(result.error), timedOut: false };
      }
    }
    return { ok: false, lost: 'the agent closed the stream before the result' };
  } catch (err) {
    if (isSilent()) return { ok: false, lost: `nothing arrived for ${COMPOSE_STREAM_SILENCE_MS / 1000} seconds` };
    return { ok: false, lost: err instanceof Error ? err.message : String(err) };
  } finally {
    clearInterval(watch);
  }
}

/** The reason of a failure goes last, because the app shows the last line of the output as the reason. */
function toStackResponse(lines: string[], result: ComposeResultFrame): AgentStackResponse {
  const output = [...lines];
  if (result.droppedLines > 0) {
    const tail = (result.tail ?? []).slice(-result.droppedLines);
    const missing = result.droppedLines - tail.length;
    if (missing > 0) output.push(`[... ${missing} ${missing === 1 ? 'line' : 'lines'} omitted ...]`);
    output.push(...tail.map((line) => line.text));
  }
  if (result.status === 'failed') output.push(...failureLines(result));
  return { status: result.status, stdout: output.join('\n'), stderr: '', exitCode: result.exitCode };
}

function failureLines({ timedOut, timeoutMs, code, detail }: ComposeResultFrame): string[] {
  if (timedOut) return [`Process timed out${timeoutMs === undefined ? '' : ` after ${timeoutMs / 1000}s`}.`];
  if (code !== undefined && isAgentRouteFailureCode(code)) return [agentRouteFailureMessage(code, { detail })];
  return detail === undefined ? [] : [detail];
}
