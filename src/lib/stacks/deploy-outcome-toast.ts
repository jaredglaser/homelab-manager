import type { DeployAction, DeployStatus, DeployTrigger } from '@/lib/deploy/types';
import type { StackDriftResolutionResult } from '@/types/stacks';
import type { ToastSeverity } from '@/hooks/toastAtom';

export interface DeployOutcomeEvent {
  host: string;
  stack: string;
  action: DeployAction;
  status: DeployStatus;
  trigger: DeployTrigger;
  message?: string | null;
}

export interface DeployOutcomeToast {
  message: string;
  severity: ToastSeverity;
}

export const MAX_MESSAGE_LENGTH = 240;

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function stripControlCharacters(line: string): string {
  return Array.from(line)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    })
    .join('');
}

const HTML_TAG = /<\/?(?:!doctype|html|head|title|meta|style|body|center|div|h[1-6]|hr|br|p|pre|span|a)\b[^>]*>/gi;
const FULL_DOCKER_ID = /\b([0-9a-f]{12})[0-9a-f]{52}\b/g;
const HAS_LETTER = /\p{L}/u;

const IMAGE_BUILD_STEP = /^\s*Image (\S+) (Building|Built)\s*$/;

const INTERRUPTED_PULL = /^\s*Image \S+ Interrupted\s*$/;

const USED_PORT_ERRORS = [
  // Another container has the port.
  /Bind for \S*:(\d+) failed: port is already allocated/,
  // A program outside Docker has it. The first wording is Docker 28 and later, the second comes from older versions.
  /failed to bind host port (?:for )?(?:\[[^\]]*\]|[\d.]*):(\d+)\b.*address already in use/,
  /listen (?:tcp|udp|sctp)[46]? (?:\[[^\]]*\]|[\d.]*):(\d+)\b.*address already in use/,
];

export const NO_READABLE_OUTPUT_REASON = 'Open this deploy in the history to see its output.';

function buildRefusedReason(host: string): string {
  return `Homelab Manager can't build images. Build it on ${host} yourself, then use its name with image: instead of build: in the compose file.`;
}

function usedPortReason(port: string, host: string): string {
  return `Port ${port} is already in use on ${host}. Choose another port in the compose file, or stop what uses it, then deploy again.`;
}

/** The first line of a deploy message without control characters, at most MAX_MESSAGE_LENGTH characters. For a failed deploy use {@link failedDeployReason}. */
export function truncateDeployMessage(message: string): string {
  return headOf(stripControlCharacters(message.split(/\r\n?|\n/)[0] ?? ''));
}

/**
 * One line that says why a deploy failed: our own text for an image that could not be built and for a used port, otherwise
 * the last error of Docker, or the last line a person can read when there is none. The server shortens the message for the live
 * update and the browser calls this again on the result, so a reason has to come back unchanged.
 */
export function failedDeployReason(message: string, host: string): string {
  const lines = message.split(/\r\n?|\n/).map((line) => stripControlCharacters(line.replace(ANSI_ESCAPE, '')));
  if (hasUnfinishedImageBuild(lines)) return buildRefusedReason(host);

  const reason = lastError(withoutInterruptedPulls(lines).map(readableText).filter((line) => HAS_LETTER.test(line)));
  if (reason === undefined) return NO_READABLE_OUTPUT_REASON;
  const port = USED_PORT_ERRORS.map((pattern) => pattern.exec(reason)?.[1]).find((match) => match !== undefined);
  return port === undefined ? tailOf(reason) : usedPortReason(port, host);
}

/**
 * The socket proxy in front of Docker refuses builds, and the error that ends up in the output depends on how far the build
 * got. So this looks for a build that Compose started and never reported as built, not for one error text.
 */
function hasUnfinishedImageBuild(lines: string[]): boolean {
  const unfinished = new Set<string>();
  for (const line of lines) {
    const [, image, step] = IMAGE_BUILD_STEP.exec(line) ?? [];
    if (step === 'Building') unfinished.add(image);
    if (step === 'Built') unfinished.delete(image);
  }
  return unfinished.size > 0;
}

/**
 * When one image cannot be pulled, Compose interrupts the other pulls and ends its output with "No such image" for each of
 * them. Nothing is known to be wrong with those images, so these lines must not hide the error of the one that failed.
 */
function withoutInterruptedPulls(lines: string[]): string[] {
  if (!lines.some((line) => INTERRUPTED_PULL.test(line))) return lines;
  return lines.filter((line) => !line.includes('No such image: '));
}

/** An error of Docker can go on over several lines, and its last line alone can be a single word such as "denied". */
function lastError(lines: string[]): string | undefined {
  const start = lines.map((line) => line.startsWith('Error response from daemon:')).lastIndexOf(true);
  if (start === -1) return lines.at(-1);
  return lines.slice(start).reduce((error, line) => (error.endsWith(line) ? error : `${error} ${line}`));
}

function readableText(line: string): string {
  return line.replace(HTML_TAG, ' ').replace(FULL_DOCKER_ID, '$1').replace(/\s+/g, ' ').trim();
}

function headOf(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  let end = MAX_MESSAGE_LENGTH;
  const boundary = text.charCodeAt(end - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function tailOf(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  const start = text.length - (MAX_MESSAGE_LENGTH - 3);
  const nextWord = text.indexOf(' ', start - 1) + 1;
  if (nextWord > 0) return `...${text.slice(nextWord)}`;
  const boundary = text.charCodeAt(start);
  return `...${text.slice(boundary >= 0xdc00 && boundary <= 0xdfff ? start + 1 : start)}`;
}

function deployNoun(action: DeployAction, trigger: DeployTrigger): string {
  if (action === 'teardown') return 'Teardown';
  if (action === 'update') return 'Image update';
  if (trigger === 'manual_rollback') return 'Rollback';
  return 'Deploy';
}

function deploySuffix(action: DeployAction, trigger: DeployTrigger): string {
  return action === 'deploy' && trigger === 'git_push' ? ' (git push)' : '';
}

/**
 * Map a deploy outcome to toast copy. Returns null for non-terminal statuses
 * ('pending', 'in_progress'), for 'cancelled', which the row of the deploy
 * shows where the user pressed Cancel, and for 'no_change' outside a UI-triggered
 * deploy (git-push/rollback no_change events are routine and would spam).
 * 'queued' does toast: a push that lands mid-deploy is otherwise silent.
 */
export function formatDeployOutcome(evt: DeployOutcomeEvent): DeployOutcomeToast | null {
  if (evt.status === 'pending' || evt.status === 'in_progress' || evt.status === 'cancelled') return null;

  if (evt.status === 'queued') {
    return { message: `Deploy of ${evt.host}/${evt.stack}${deploySuffix(evt.action, evt.trigger)} queued behind an active deploy`, severity: 'info' };
  }

  if (evt.status === 'no_change') {
    if (evt.trigger !== 'ui') return null;
    return { message: `No changes detected for ${evt.host}/${evt.stack}`, severity: 'info' };
  }

  const base = `${deployNoun(evt.action, evt.trigger)} of ${evt.host}/${evt.stack}${deploySuffix(evt.action, evt.trigger)}`;

  if (evt.status === 'succeeded') {
    return { message: `${base} succeeded`, severity: 'success' };
  }

  if (!evt.message) return { message: `${base} failed`, severity: 'error' };
  const reason = failedDeployReason(evt.message, evt.host);
  return { message: `${base} failed${reason === NO_READABLE_OUTPUT_REASON ? '.' : ':'} ${reason}`, severity: 'error' };
}

/**
 * A resolution that ran a deploy reports that deploy's outcome, because the
 * deploy can fail after the destructive step has already overwritten or torn
 * down the host's copy.
 */
export function formatDriftResolutionOutcome(
  host: string,
  stack: string,
  result: Pick<StackDriftResolutionResult, 'recoveryCommitSha' | 'deployStatus' | 'deployLogs'>,
): DeployOutcomeToast {
  const archived = result.recoveryCommitSha
    ? `Host copy archived in ${result.recoveryCommitSha.slice(0, 7)}.`
    : '';
  const withArchive = (message: string) => {
    if (!archived) return message;
    return `${message}${message.endsWith('.') ? '' : '.'} ${archived}`;
  };

  if (!result.deployStatus) {
    return { message: withArchive(`Resolved drift for ${host}/${stack}`), severity: 'success' };
  }

  const outcome = formatDeployOutcome({
    host,
    stack,
    action: 'deploy',
    status: result.deployStatus,
    trigger: 'ui',
    message: result.deployLogs,
  });
  if (!outcome) {
    return { message: withArchive(`Drift resolution for ${host}/${stack} is still deploying`), severity: 'info' };
  }
  return { message: withArchive(outcome.message), severity: outcome.severity };
}

export interface DeployToastGate {
  /** Atomic test-and-set: true (and marks seen) the first time a deployId is passed, false on every later call. */
  shouldToast(deployId: number): boolean;
  /** Alias for shouldToast, used at mutation onMutate time to pre-claim a deployId before the stream outcome can arrive. */
  claim(deployId: number): boolean;
  /** Undo a claim so a later stream outcome can still toast. Used when the mutation that pre-claimed fails client-side. */
  release(deployId: number): void;
}

/** Factory for tests; production code uses the singleton `deployToastGate` below. */
export function createDeployToastGate(): DeployToastGate {
  const seen = new Set<number>();
  function shouldToast(deployId: number): boolean {
    if (seen.has(deployId)) return false;
    seen.add(deployId);
    return true;
  }
  function release(deployId: number): void {
    seen.delete(deployId);
  }
  return { shouldToast, claim: shouldToast, release };
}

export const deployToastGate = createDeployToastGate();
