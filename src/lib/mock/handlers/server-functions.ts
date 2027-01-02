import { http, HttpResponse } from 'msw/http';
import { fromJSON, toCrossJSONAsync } from 'seroval';
// Both directions need the plugin list the TanStack client uses; without its
// ShallowErrorPlugin an Error with a non-serializable own property (a ZodError)
// fails to encode instead of reaching the client.
import { defaultSerovalPlugins, makeSerovalPlugin } from '@tanstack/router-core/ssr/client';
import { TaggedServerError, taggedServerErrorAdapter, type ServerFailureCode } from '@/lib/errors/tagged-server-error';

import * as dockerFns from '@/lib/mock/functions/docker.functions';
import * as zfsFns from '@/lib/mock/functions/zfs.functions';
import * as proxmoxFns from '@/lib/mock/functions/proxmox.functions';
import * as settingsFns from '@/lib/mock/functions/settings.functions';
import * as stacksFns from '@/lib/mock/functions/stacks.functions';
import * as authFns from '@/lib/mock/functions/auth.functions';
import * as hostsFns from '@/lib/mock/functions/hosts.functions';
import * as gitTokenFns from '@/lib/mock/functions/git-tokens.functions';
import { functionIdFromUrl, resolveFunctionName } from '@/lib/mock/handlers/function-id';

/** A server function invocation as decoded from the wire. */
interface ServerFnPayload {
  data?: unknown;
  context?: unknown;
}

type ServerFnMock = (payload: ServerFnPayload) => unknown | Promise<unknown>;

/**
 * Wrap a mock that takes the `{ data }` call shape (as the real server functions
 * do). The `never` parameter accepts each mock's specific input type so they share
 * one dispatch signature, and the wire payload is already validated upstream.
 */
function fn(impl: (opts: never) => unknown | Promise<unknown>): ServerFnMock {
  return (payload) => impl(payload as never);
}

/** Wrap a mock that takes the raw `data` object instead of `{ data }`. */
function withData(impl: (data: never) => unknown | Promise<unknown>): ServerFnMock {
  return (payload) => impl(payload.data as never);
}

/**
 * Maps each `createServerFn` export name to its demo implementation. The names
 * mirror the real server functions in `src/data/**`, so a call the app already
 * makes in production is intercepted here and answered with mock data instead of
 * reaching the (absent) backend.
 */
const registry: Record<string, ServerFnMock> = {
  // Docker
  getHistoricalDockerStats: fn(dockerFns.getHistoricalDockerStats),
  getDockerEntityIcons: fn(dockerFns.getDockerEntityIcons),
  getContainerHistory: fn(dockerFns.getContainerHistory),
  updateContainerIcon: fn(dockerFns.updateContainerIcon),
  clearContainerIcon: fn(dockerFns.clearContainerIcon),
  controlContainer: fn(dockerFns.controlContainer),

  // ZFS
  getHistoricalZFSStats: fn(zfsFns.getHistoricalZFSStats),
  listZfsNodes: fn(zfsFns.listZfsNodes),
  getZfsLastSample: withData(zfsFns.getZfsLastSample),
  createZfsNode: withData(zfsFns.createZfsNode),
  getZfsNodeSetupScript: withData(zfsFns.getZfsNodeSetupScript),
  scanZfsNodeHostKey: withData(zfsFns.scanZfsNodeHostKey),
  confirmZfsNodeHostKey: withData(zfsFns.confirmZfsNodeHostKey),
  verifyZfsNode: withData(zfsFns.verifyZfsNode),
  removeZfsNode: withData(zfsFns.removeZfsNode),

  // Proxmox
  getHistoricalProxmoxStats: fn(proxmoxFns.getHistoricalProxmoxStats),
  listProxmoxConnections: fn(proxmoxFns.listProxmoxConnections),
  saveProxmoxConnection: withData(proxmoxFns.saveProxmoxConnection),
  testProxmoxConnection: withData(proxmoxFns.testProxmoxConnection),
  removeProxmoxConnection: withData(proxmoxFns.removeProxmoxConnection),

  // Settings
  updateSetting: fn(settingsFns.updateSetting),
  updateUserSetting: fn(settingsFns.updateUserSetting),

  // Stacks
  listStacks: fn(stacksFns.listStacks),
  getStackDetail: fn(stacksFns.getStackDetail),
  triggerDeploy: fn(stacksFns.triggerDeploy),
  resumeDeploy: fn(stacksFns.resumeDeploy),
  rejectDeploy: fn(stacksFns.rejectDeploy),
  cancelDeploy: fn(stacksFns.cancelDeploy),
  scanDrift: fn(stacksFns.scanDrift),
  resolveDrift: fn(stacksFns.resolveDrift),
  getDeployHistory: fn(stacksFns.getDeployHistory),
  saveComposeFile: fn(stacksFns.saveComposeFile),
  getStackVariableValues: fn(stacksFns.getStackVariableValues),
  setVariableValue: fn(stacksFns.setVariableValue),
  deleteVariable: fn(stacksFns.deleteVariable),
  listManagedHostNames: fn(stacksFns.listManagedHostNames),
  createStack: fn(stacksFns.createStack),
  deleteStack: fn(stacksFns.deleteStack),
  updateStackSettings: fn(stacksFns.updateStackSettings),
  ensureVariablesExist: fn(stacksFns.ensureVariablesExist),
  controlStack: fn(stacksFns.controlStack),
  getImageUpdateInfo: fn(stacksFns.getImageUpdateInfo),
  getImageChangelog: fn(stacksFns.getImageChangelog),
  checkImageUpdates: fn(stacksFns.checkImageUpdates),

  // Auth
  getSession: fn(authFns.getSession),
  listUsers: fn(authFns.listUsers),
  listSessions: fn(authFns.listSessions),
  revokeSession: fn(authFns.revokeSession),
  revokeAllUserSessions: fn(authFns.revokeAllUserSessions),
  getRoleMapping: fn(authFns.getRoleMapping),

  // Managed hosts (mocks take the raw data object)
  listAgentsInventory: fn(hostsFns.listAgentsInventory),
  createPendingHost: withData(hostsFns.createPendingHost),
  updateHost: withData(hostsFns.updateHost),
  removeHost: withData(hostsFns.removeHost),
  checkHostHealth: withData(hostsFns.checkHostHealth),
  getHostPublicJwk: withData(hostsFns.getHostPublicJwk),
  rotateHostKeypair: withData(hostsFns.rotateHostKeypair),
  rotateHostTls: withData(hostsFns.rotateHostTls),
  updateAgent: withData(hostsFns.updateAgent),

  // Git tokens
  listGitTokens: fn(gitTokenFns.listGitTokens),
  createGitToken: fn(gitTokenFns.createGitToken),
  revokeGitToken: fn(gitTokenFns.revokeGitToken),
};

export const registeredServerFnNames: readonly string[] = Object.keys(registry);

/**
 * Decode the seroval-serialized `{ data, context }` payload that TanStack Start
 * sends. GET requests carry it in the `payload` query param; POST requests in the
 * JSON body. Returns an empty payload when there is nothing to decode.
 */
async function decodePayload(request: Request): Promise<ServerFnPayload> {
  let raw: string | null = null;
  if (request.method === 'GET') {
    raw = new URL(request.url).searchParams.get('payload');
  } else {
    const text = await request.text();
    raw = text.length > 0 ? text : null;
  }
  if (!raw) return {};
  try {
    return (
      (fromJSON(JSON.parse(raw), { plugins: defaultSerovalPlugins }) as ServerFnPayload) ?? {}
    );
  } catch {
    return {};
  }
}

/**
 * E2e override hook. Playwright seeds `window.__mockServerFnOverrides` (a plain
 * map of export name -> result) via an init script before navigation, and MSW
 * runs its handlers in the page, so it reads that map here. This is how tests
 * reshape a single response (empty list, alternate session) without
 * touching the shared mocks. `page.route` cannot do this: the service worker
 * answers the request before it reaches Playwright's network layer.
 */
export function readOverride(name: string): { hit: boolean; value: unknown } {
  const overrides = (globalThis as { __mockServerFnOverrides?: Record<string, unknown> })
    .__mockServerFnOverrides;
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, name)) {
    return { hit: true, value: overrides[name] };
  }
  return { hit: false, value: undefined };
}

interface MockRejection {
  message: string;
  code?: ServerFailureCode;
  field?: string | null;
}

/** The failure half of the override hook: `window.__mockServerFnRejections` maps an export name to the error it throws. */
function readRejection(name: string): Error | null {
  const rejections = (globalThis as { __mockServerFnRejections?: Record<string, MockRejection> })
    .__mockServerFnRejections;
  const rejection = rejections && Object.prototype.hasOwnProperty.call(rejections, name) ? rejections[name] : undefined;
  if (!rejection) return null;
  return rejection.code
    ? new TaggedServerError(rejection.code, rejection.message, rejection.field ?? null)
    : new Error(rejection.message);
}

export async function handleServerFn(request: Request): Promise<Response> {
  const segment = functionIdFromUrl(request.url);
  const name = segment ? resolveFunctionName(segment) : null;

  if (name) {
    const rejection = readRejection(name);
    if (rejection) return serializedResponse(undefined, rejection);
    const override = readOverride(name);
    if (override.hit) return serializedResponse(override.value);
  }

  const mock = name ? registry[name] : undefined;

  if (!mock) {
    // No real backend exists in demo / e2e, so answer with null rather than
    // passing through (which would 404). The warning surfaces the missing mock
    // during test authoring.
    console.warn(`[mock] no handler for server function "${name ?? segment}"`);
    return serializedResponse(null);
  }

  const payload = await decodePayload(request);
  try {
    const result = await mock(payload);
    return await serializedResponse(result);
  } catch (error) {
    // Keep parity with the real server: a thrown handler is delivered as the
    // envelope's `error`, which the client rethrows, rather than a raw 500.
    return serializedResponse(undefined, error);
  }
}

/**
 * Mirror the real server's success response exactly: a seroval cross-JSON body
 * of the `{ result?, error?, context }` envelope, plus the `x-tss-serialized`
 * header. TanStack's client middleware reads `.result` off that envelope (and
 * throws `.error`), so returning the bare value resolves the call to undefined.
 */
async function serializedResponse(
  result: unknown,
  error?: unknown,
): Promise<Response> {
  // An own `error: undefined` key trips the client's `"error" in envelope` check into rejecting every success with undefined.
  const envelope: Record<string, unknown> = {};
  if (result !== undefined) envelope.result = result;
  if (error !== undefined) envelope.error = error;
  envelope.context = {};
  const crossJson = await toCrossJSONAsync(envelope, {
    refs: new Map(),
    plugins: [makeSerovalPlugin(taggedServerErrorAdapter), ...defaultSerovalPlugins],
  });
  return new HttpResponse(JSON.stringify(crossJson), {
    headers: {
      'Content-Type': 'application/json',
      'x-tss-serialized': 'true',
    },
  });
}

export const serverFunctionHandlers = [
  http.all(/\/_serverFn\//, ({ request }) => handleServerFn(request)),
];
