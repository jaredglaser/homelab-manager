import { readFileSync } from 'node:fs';
import js from '@eslint/js';
import pluginQuery from '@tanstack/eslint-plugin-query';
import pluginRouter from '@tanstack/eslint-plugin-router';
import betterTailwind from 'eslint-plugin-better-tailwindcss';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { endpointAuthRule } from './scripts/eslint-rules/endpoint-auth.mjs';
import { envListRule } from './scripts/eslint-rules/env-list.mjs';
import { modalBusyRule } from './scripts/eslint-rules/modal-busy.mjs';
import { sharedPgListenerRule } from './scripts/eslint-rules/shared-pg-listener.mjs';

// WS mux seam: one browser WebSocket, frames built at the mux seam, keepalive
// timing from one constants module, and a tripwire against the deleted SSE surface.
const WS_MUX_SOCKET = {
  selector: "NewExpression[callee.name='WebSocket']",
  message:
    'Do not open a raw WebSocket outside the mux seam. Use MuxConnection from src/lib/mux/mux-connection.ts for live topics. The exec terminal keeps its direct socket in src/hooks/useContainerTerminal.ts with its server bridge in server/routes/api/docker-exec.',
};

const WS_MUX_FRAME = {
  selector:
    ":matches(Property[key.name='type'], Property[key.value='type']) > Literal[value=/^(?:sub|unsub|ack|event|ping)$/]",
  message:
    'Hand-rolled mux frame. Build wire frames at the mux seam (src/lib/mux/* via src/lib/mux/protocol.ts, or the server endpoint server/routes/api/mux.ts) so the frame grammar stays in one place.',
};

const WS_MUX_TIMING_LITERAL = {
  selector:
    "Property[key.name=/(?:^|[^a-zA-Z])(?:ping|PING)|Ping/][value.type='Literal'][value.raw=/^[0-9]/], Property[key.name=/heartbeat|keepalive|backoff|retr(?:y|ies)|reconnect/i][value.type='Literal'][value.raw=/^[0-9]/], Property[key.value=/(?:^|[^a-zA-Z])(?:ping|PING)|Ping/][value.type='Literal'][value.raw=/^[0-9]/], Property[key.value=/heartbeat|keepalive|backoff|retr(?:y|ies)|reconnect/i][value.type='Literal'][value.raw=/^[0-9]/]",
  message:
    'Mux keepalive and reconnect timing must reference src/lib/mux/keepalive.ts (PING_INTERVAL_MS, RECONNECT_BASE_BACKOFF_MS, RECONNECT_MAX_BACKOFF_MS). A numeric literal here drifts from the shared cadence.',
};

const WS_MUX_TIMING_CONST = {
  selector:
    "VariableDeclarator[id.name=/(?:^|[^a-zA-Z])(?:ping|PING)|Ping/][init.type='Literal'][init.raw=/^[0-9]/], VariableDeclarator[id.name=/heartbeat|keepalive|reconnect/i][init.type='Literal'][init.raw=/^[0-9]/]",
  message:
    'Mux keepalive and reconnect constants live in src/lib/mux/keepalive.ts (PING_INTERVAL_MS, RECONNECT_BASE_BACKOFF_MS, RECONNECT_MAX_BACKOFF_MS). Reference them instead of re-hardcoding the cadence.',
};

const WS_MUX_SSE_TRIPWIRE = {
  selector: "Identifier[name='createSseStream']",
  message:
    'createSseStream is the deleted web SSE seam. Stream over the WS mux (src/lib/mux). The only sanctioned createSseStream is the agent-side seam agent/src/lib/sse-stream.ts for web-to-agent hops.',
};

// Agent TLS seam: a raw fetch or WebSocket built from an agent-URL variable fails the per-host
// certificate check and the caller retries it as a fake agent outage. Matched argument shapes:
// identifiers named agent/agentBase/agentBaseUrl/agentUrl and their .agentUrl-style and computed
// members. A URL held under another name, or reached through an alias of fetch, still escapes.
const AGENT_TLS_URL_NAME = "/^agent(?:Base)?(?:Url)?$/i";
const AGENT_TLS_CALLEES = {
  fetch: [
    `CallExpression[callee.name='fetch']`,
    `CallExpression[callee.object.name=/^(globalThis|window|self)$/][callee.property.name='fetch']`,
  ],
  websocket: [
    `NewExpression[callee.name='WebSocket']`,
    `NewExpression[callee.object.name=/^(globalThis|window|self)$/][callee.property.name='WebSocket']`,
  ],
};
const AGENT_TLS_URL_ARGS = [
  `Identifier[name=${AGENT_TLS_URL_NAME}]`,
  `MemberExpression[property.name=${AGENT_TLS_URL_NAME}]`,
  `MemberExpression[computed=true][property.value=${AGENT_TLS_URL_NAME}]`,
];
function agentTlsSelector(callees) {
  return callees.flatMap((callee) => AGENT_TLS_URL_ARGS.map((arg) => `${callee} ${arg}`)).join(', ');
}
const AGENT_TLS_FETCH = {
  selector: agentTlsSelector(AGENT_TLS_CALLEES.fetch),
  message:
    'Raw fetch() to an agent URL bypasses the pinned per-host TLS certificate and fails with "self signed certificate" on https agents while the caller retries forever. Use agentFetch from src/lib/clients/agent-http.ts with the host caCertPem (null for http URLs).',
};
const AGENT_TLS_WEBSOCKET = {
  selector: agentTlsSelector(AGENT_TLS_CALLEES.websocket),
  message:
    'Raw WebSocket() to an agent URL bypasses the pinned per-host TLS certificate and fails the TLS handshake on wss agents. Use openAgentWebSocket from src/lib/clients/agent-http.ts with the host caCertPem (null for ws URLs).',
};

const WS_MUX_SEAM_RESTRICTIONS = [
  WS_MUX_SOCKET,
  WS_MUX_FRAME,
  WS_MUX_TIMING_LITERAL,
  WS_MUX_TIMING_CONST,
  WS_MUX_SSE_TRIPWIRE,
];
const AGENT_TLS_RESTRICTIONS = [AGENT_TLS_FETCH, AGENT_TLS_WEBSOCKET];
export const SOURCE_RESTRICTIONS = [...WS_MUX_SEAM_RESTRICTIONS, ...AGENT_TLS_RESTRICTIONS];

const QUERY_CLIENT_PACKAGE = "/^@tanstack\\/(?:react-query|query-core)$/";
const QUERY_CLIENT_SINGLETON = {
  selector: [
    "NewExpression:matches([callee.name='QueryClient'], [callee.property.name='QueryClient'])",
    `ImportDeclaration[source.value=${QUERY_CLIENT_PACKAGE}][importKind!='type'] > ImportSpecifier[imported.name='QueryClient'][importKind!='type']`,
    `ExportNamedDeclaration[source.value=${QUERY_CLIENT_PACKAGE}][exportKind!='type'] > ExportSpecifier[local.name='QueryClient'][exportKind!='type']`,
    `ExportAllDeclaration[source.value=${QUERY_CLIENT_PACKAGE}][exportKind!='type']`,
  ].join(', '),
  message: 'Use the shared queryClient from @/lib/query-client. A second QueryClient splits the cache (AGENTS.md#routing).',
};

const keyed = (name) => `Property:matches([key.name=${name}], [key.value=${name}])`;
const ROUTE_OPTIONS_CALL =
  ":matches(CallExpression[callee.callee.name=/^(?:createFileRoute|createRootRouteWithContext)$/], CallExpression[callee.name='createRootRoute'])";
const PAGE_ROUTE_CLIENT_ONLY = {
  selector: [
    `${ROUTE_OPTIONS_CALL}[arguments.length=0]`,
    `${ROUTE_OPTIONS_CALL} > .arguments:first-child:not(ObjectExpression)`,
    `${ROUTE_OPTIONS_CALL} > ObjectExpression:not(:has(> ${keyed("'ssr'")}:matches([value.value=false], [value.expression.value=false]))):not(:has(> ${keyed("'server'")}):not(:has(> ${keyed('/[cC]omponent$|^(?:loader|beforeLoad)$/')})))`,
  ].join(', '),
  message:
    'Give this route an options object literal with ssr: false. Every page route renders only in the browser (AGENTS.md#routing).',
};

const MOCK_LAYER_IMPORT = {
  selector:
    ':matches(ImportDeclaration, ImportExpression, ExportAllDeclaration, ExportNamedDeclaration)[source.value=/(?:^@\\/|\\/)lib\\/mock(?:\\/|$)|^\\.\\.?\\/(?:.*\\/)?mock\\//]',
  message:
    'Only src/client.tsx starts the mock layer. Branch on IS_MOCK_ENABLED from @/lib/constants/mock and keep mock code in src/lib/mock.',
};

// A hex or a CSS color function, also after _ in a Tailwind arbitrary value. color-mix(), &#123;, url(#id) and href anchors pass.
const COLOR_LITERAL_PATTERN =
  '/(?<![0-9A-Za-z&]|url\\()#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-zA-Z])|(?<![a-z-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\(/i';
const COLOR_LITERAL = {
  selector: `:matches(Literal[value=${COLOR_LITERAL_PATTERN}], TemplateElement[value.raw=${COLOR_LITERAL_PATTERN}]):not(JSXAttribute[name.name='href'] Literal)`,
  message:
    'Use a design token from src/App.css (bg-card, text-muted-foreground, border-border, var(--chart-cpu)) instead of a literal color (AGENTS.md#tailwind-only). Literal palette colors live only in src/hooks/useLightPaletteEffect.ts. For text such as #123 or color(s), or a color built from tokens, disable this line with the reason.',
};

const TABLE_ELEMENT = '/^(?:table|thead|tbody|tfoot|tr|th|td)$/';
const CREATE_TABLE_ELEMENT = `CallExpression:matches([callee.name='createElement'], [callee.property.name='createElement'])`;
const RAW_TABLE_ELEMENT = {
  selector: [
    `JSXOpeningElement[name.name=${TABLE_ELEMENT}]`,
    `${CREATE_TABLE_ELEMENT}[arguments.0.value=${TABLE_ELEMENT}i]`,
    `${CREATE_TABLE_ELEMENT}[arguments.0.type='TemplateLiteral'][arguments.0.expressions.length=0][arguments.0.quasis.0.value.cooked=${TABLE_ELEMENT}i]`,
  ].join(', '),
  message:
    'Use the shared DataTable from src/components/ui/datatable, or Table from src/components/ui/table.tsx, instead of a raw table element (AGENTS.md#mux-topics).',
};

// no-unknown-classes reads a class string in className, cn(), cva(), a classList call, a variable or prop whose name ends in
// CLASS_KEY, or such a key in an object written in a prop. It skips .join(), other calls,
// ref.current!.classList, and any string with one of these above it, however far up: the left of a logical expression, the
// test of a ternary, or a binary expression other than +.
const CLASS_KEY = '(?:[cC]lassNames?|Class(?:es)?|CLASS(?:ES)?)';
const CLASS_VALUES = [{ type: 'strings' }, { type: 'objectValues' }];
const CLASS_STRING_SELECTORS = [
  ...['variable', 'attribute'].map((kind) => ({
    kind,
    name: `^.*${CLASS_KEY}$`,
    match: [...CLASS_VALUES, { type: 'anonymousFunctionReturn', match: CLASS_VALUES }],
  })),
  { kind: 'attribute', name: '^.*$', match: [{ type: 'objectValues', path: `^(?:.*\\.)?\\w*${CLASS_KEY}(?:\\..*)?$` }] },
  { kind: 'callee', path: '^(?:cn|.*classList\\.(?:add|remove|toggle|replace))$', match: CLASS_VALUES },
];

const held = (type, ...paths) => `${type}:matches(${paths.map((path) => `[${path}=/${CLASS_KEY}$/]`).join(', ')})`;
const CLASS_ATTRIBUTE = held('JSXAttribute', 'name.name');
const CLASS_VARIABLE = held('VariableDeclarator', 'id.name');
const CLASS_PROPERTY = held('Property', 'key.name', 'key.value');
const INLINE_PROPERTY = 'JSXAttribute > JSXExpressionContainer > ObjectExpression > Property';
const READ_PROPERTY = `:matches(${INLINE_PROPERTY}, ${INLINE_PROPERTY} > ObjectExpression > Property, ${CLASS_VARIABLE} > :not(CallExpression) Property, CallExpression[callee.name='cva'] Property)`;
const CLASS_FUNCTION = `:matches(${held('FunctionDeclaration', 'id.name')}, :matches(${CLASS_ATTRIBUTE} > JSXExpressionContainer, ${CLASS_VARIABLE} > CallExpression, ${CLASS_PROPERTY}) > :function)`;
const UNREAD_CLASS_POSITIONS = [
  `${held('AssignmentExpression', 'left.name', 'left.property.name', 'left.property.value')} > .right`,
  `:matches(${held('AssignmentPattern', 'left.name')}, ${CLASS_PROPERTY} > AssignmentPattern) > .right`,
  `${CLASS_PROPERTY}:not(${READ_PROPERTY}) > .value:not(AssignmentPattern, :function)`,
  "CallExpression[callee.property.name='setAttribute'][arguments.0.value='class'] > .arguments:nth-child(2)",
  `${CLASS_FUNCTION} ReturnStatement:not(${CLASS_FUNCTION} :function ReturnStatement) > .argument`,
  `:matches(${CLASS_VARIABLE} > CallExpression, ${CLASS_PROPERTY}) > ArrowFunctionExpression > .body:not(BlockStatement)`,
];
const JOIN = "[callee.property.name='join']";
const STRING = ':matches(Literal[value=type(string)], TemplateLiteral)';
const CLASS_SITE = `:matches(${CLASS_ATTRIBUTE}, ${CLASS_VARIABLE}, ${CLASS_PROPERTY}, CallExpression[callee.name='cn'])`;
const FALLBACK_LEFT =
  `LogicalExpression[operator!='&&'] > .left:matches(LogicalExpression, ConditionalExpression, MemberExpression):has(:matches(LogicalExpression[operator='&&'], ConditionalExpression) > ${STRING}, MemberExpression > :matches(ObjectExpression, ArrayExpression))`;
// The plugin still reads a plain className="..." there.
const SKIPPED_SITE = `${CLASS_SITE}:not([name.name='className'][value.type='Literal']):has(${STRING})`;
const UNREAD_CLASS_STRING = {
  selector: [
    `:matches(${UNREAD_CLASS_POSITIONS.join(', ')}):not(Identifier, MemberExpression, ChainExpression, TSNonNullExpression, CallExpression:not(${JOIN}))`,
    `${CLASS_SITE} :matches(CallExpression${JOIN}, ${FALLBACK_LEFT})`,
    `:matches(LogicalExpression > .left, ConditionalExpression > .test, BinaryExpression[operator!='+']):matches(${SKIPPED_SITE}, :has(${SKIPPED_SITE}))`,
  ].join(', '),
  message:
    'The Tailwind lint cannot read a class string here. Put it in cn(), or in a constant or arrow function whose name ends in Class, with no .join and outside the left of ||, ?? or &&, a ternary test and a comparison (AGENTS.md#tailwind-only).',
};

export const REPO_RESTRICTIONS = [QUERY_CLIENT_SINGLETON, MOCK_LAYER_IMPORT, COLOR_LITERAL, RAW_TABLE_ELEMENT];
export const APP_RESTRICTIONS = [...REPO_RESTRICTIONS, PAGE_ROUTE_CLIENT_ONLY, UNREAD_CLASS_STRING];
const APP_SOURCE_RESTRICTIONS = [...SOURCE_RESTRICTIONS, ...APP_RESTRICTIONS];

// Paths from a node to the runner at the root of its chain: test, bt.test, test.describe, test.concurrent.each(table).
const TEST_RUNNER = '/^(?:test|it|describe)$/';
const RUNNER_PATHS = ['', '.object', '.object.object', '.callee.object', '.callee.object.object'];
const runnerAt = (base) =>
  `:matches(${RUNNER_PATHS.flatMap((path) => ['name', 'property.name', 'property.value'].map((key) => `[${base}${path}.${key}=${TEST_RUNNER}]`)).join(', ')})`;
const modifier = (names, prefix = '') =>
  `:matches([${prefix}property.name=${names}], [${prefix}computed=true][${prefix}property.value=${names}], [${prefix}computed=true][${prefix}property.expressions.length=0][${prefix}property.quasis.0.value.cooked=${names}])`;
const SKIP_ALIAS = '/^(?:xit|xtest|xdescribe)$/';

const FOCUSED_TEST = {
  selector: `MemberExpression${modifier('/^only$/')}${runnerAt('object')}`,
  message: 'Remove .only: it drops every other test from the run without failing it.',
};
const SKIPPED_TEST = {
  selector: [
    `MemberExpression${modifier('/^(?:skip|todo)$/')}${runnerAt('object')}`,
    `CallExpression:matches([callee.name=${SKIP_ALIAS}], [callee.property.name=${SKIP_ALIAS}], [callee.object.name=${SKIP_ALIAS}])`,
    `ImportDeclaration[source.value='bun:test'] > ImportSpecifier[imported.name=${SKIP_ALIAS}]`,
    `ExportNamedDeclaration[source.value='bun:test'] > ExportSpecifier[local.name=${SKIP_ALIAS}]`,
  ].join(', '),
  message:
    'Remove .skip, .todo, xit, xtest or xdescribe: each drops a test from the run without failing it. For a test some machines cannot run, use test.skipIf(condition).',
};
// Playwright's test.skip(condition, reason) is a runtime skip and stays allowed. A title first, a test body, or no arguments skips for good.
const SKIPPED_E2E_TEST = {
  selector: [
    `CallExpression${modifier('/^(?:skip|fixme)$/', 'callee.')}${runnerAt('callee.object')}:matches([arguments.length=0], [arguments.0.type='TemplateLiteral'], [arguments.0.value=type(string)], :has(> .arguments:nth-child(2):function), :has(> .arguments:nth-child(3):function))`,
    `CallExpression${modifier('/^(?:skip|fixme)$/', 'callee.')}:matches([callee.object.name='describe'], [callee.object.property.name='describe'])`,
  ].join(', '),
  message:
    'Remove this test.skip or test.fixme: it drops the test from the run without failing it. To skip on some browsers or setups, call test.skip(condition, reason).',
};

const HOOK = '/^(?:(?:before|after)(?:All|Each)|onTestFinished)$/';
const TIMEOUT_OPTION = `:matches(ObjectExpression:not(:first-child):has(> SpreadElement, > ${keyed("'timeout'")}))`;
const TEST_TIMEOUT_MESSAGE =
  'Do not change the test timeout. Every test and hook has the 2000ms limit from src/lib/test/test-timeout.ts (AGENTS.md#test-timeout). Fix the slow test at its cause.';

export const TEST_FILE_RESTRICTIONS = [
  {
    selector:
      "AwaitExpression > NewExpression[callee.name='Promise'] > :function CallExpression[callee.name='setTimeout']",
    message:
      'Do not await a bare setTimeout to let async settle (AGENTS.md#no-bare-timers). Await a deterministic signal, use waitFor/findBy*, or spy on globalThis.setTimeout.',
  },
  FOCUSED_TEST,
  SKIPPED_TEST,
  {
    selector: "ImportDeclaration[source.value='bun:test'] > ImportNamespaceSpecifier",
    message: 'Import what you use from bun:test by name. Lint cannot tell a namespace call such as bt.setDefaultTimeout from page.setDefaultTimeout.',
  },
  {
    selector: [
      "CallExpression:matches([callee.name='setDefaultTimeout'], [callee.computed=true][callee.property.value='setDefaultTimeout'])",
      "CallExpression:matches([callee.property.name='setTimeout'], [callee.property.value='setTimeout']):matches([callee.object.name='jest'], [callee.object.property.name='jest'])",
      "ImportDeclaration[source.value='bun:test'] > ImportSpecifier[imported.name='setDefaultTimeout']",
      "ExportNamedDeclaration[source.value='bun:test'] > ExportSpecifier[local.name='setDefaultTimeout']",
      // Bun reads a timeout from an options object, or from a number passed after the body. Neither a variable nor a spread shows what it holds.
      `CallExpression${runnerAt('callee')} > .arguments${TIMEOUT_OPTION}`,
      `CallExpression${runnerAt('callee')}[arguments.length=3]:not(:has(> ObjectExpression.arguments)) > .arguments:not(:first-child, :function)`,
      `CallExpression[callee.name=${HOOK}] > .arguments${TIMEOUT_OPTION}`,
      `CallExpression[callee.name=${HOOK}] > .arguments:nth-child(2):not(:function, ObjectExpression)`,
    ].join(', '),
    message: TEST_TIMEOUT_MESSAGE,
  },
];
export const E2E_RESTRICTIONS = [FOCUSED_TEST, SKIPPED_E2E_TEST];

const restrictSyntax = (selectors, ...lifted) => {
  const unknown = lifted.filter((entry) => !selectors.includes(entry));
  if (unknown.length > 0) throw new Error(`restrictSyntax lifts selectors its list does not hold: ${unknown.map((entry) => entry.selector).join(' | ')}`);
  return ['error', ...selectors.filter((entry) => !lifted.includes(entry))];
};

const flattenUnion = (node) =>
  node.types.flatMap((member) => (member.type === 'TSUnionType' ? flattenUnion(member) : [member]));

const isStringNumberUnion = (members) => {
  const kinds = members.map((member) => member.type);
  return kinds.includes('TSStringKeyword') && kinds.includes('TSNumberKeyword');
};

const isDateStringUnion = (members) =>
  members.some((member) => member.type === 'TSTypeReference' && member.typeName?.name === 'Date') &&
  members.some((member) => member.type === 'TSStringKeyword');

const noOverwideUnionRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Resolve a wire type to the one it actually carries. A string-or-number union hides which one, and the coercion it invites masks a wrong value as NaN.',
    },
    schema: [],
    messages: {
      overwide:
        'This unions a string with a number, or a Date with a string, so nothing downstream knows which one arrives. Pick the type the value actually carries, or disable this rule on the line with the reason it can genuinely be either.',
    },
  },
  create(context) {
    return {
      TSUnionType(node) {
        if (node.parent.type === 'TSUnionType') return;
        const members = flattenUnion(node);
        if (isStringNumberUnion(members) || isDateStringUnion(members)) {
          context.report({ node, messageId: 'overwide' });
        }
      },
    };
  },
};

function objectLiteralKey(property) {
  if (property.type !== 'Property' || property.computed) return null;
  if (property.key.type === 'Identifier') return property.key.name;
  if (property.key.type === 'Literal') return String(property.key.value);
  return null;
}

function unwrapExpression(node) {
  let current = node;
  while (
    current
    && (current.type === 'TSSatisfiesExpression'
      || current.type === 'TSAsExpression'
      || current.type === 'TSNonNullExpression')
  ) {
    current = current.expression;
  }
  return current;
}

const agentErrorCodeRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Response.json error bodies in agent route modules must carry a code from AGENT_ROUTE_FAILURE_CODES beside the human message.',
    },
    schema: [],
    messages: {
      missingCode:
        'This error body sends prose only. Wrap it in routeErrorBody(code, message) from agent/src/lib/error-body.ts, with a code from AGENT_ROUTE_FAILURE_CODES in agent/src/types.ts, so a caller branches on the reason instead of matching the message.',
    },
  },
  create(context) {
    return {
      "CallExpression[callee.object.name='Response'][callee.property.name='json']"(node) {
        const body = unwrapExpression(node.arguments[0]);
        if (!body || body.type !== 'ObjectExpression') return;
        const keys = body.properties.map(objectLiteralKey);
        if (!keys.includes('error') || keys.includes('code')) return;
        context.report({ node: body, messageId: 'missingCode' });
      },
    };
  },
};

// Manager files that read agent response bodies. The agent's wire schemas live in
// agent/src/types.ts (HTTP) and agent/src/types/protocol.ts (SSE), so a reader here parses with
// those instead of describing the body again (AGENTS.md#agent-wire-schemas).
const AGENT_WIRE_READERS = [
  'src/lib/clients/**/*.ts',
  'src/lib/services/agent-*.ts',
  'src/data/hosts/handlers.ts',
  'src/worker/collectors/**/*.ts',
];

const noLocalAgentSchemaRule = {
  meta: {
    type: 'problem',
    docs: { description: 'Agent body schemas are declared once in the agent contract, not in the manager code that reads them.' },
    schema: [],
    messages: {
      localSchema:
        'This declares an object schema in a file that reads agent bodies. Declare the body in agent/src/types.ts (HTTP) or agent/src/types/protocol.ts (SSE), infer its type there, and parse with that schema (AGENTS.md#agent-wire-schemas).',
    },
  },
  create(context) {
    return {
      "CallExpression[callee.object.name='z'][callee.property.name=/^(?:object|strictObject|looseObject)$/]"(node) {
        context.report({ node, messageId: 'localSchema' });
      },
    };
  },
};

const noAgentBodyCastRule = {
  meta: {
    type: 'problem',
    docs: { description: 'A parsed agent body is checked against the shared schema, not cast to a type.' },
    schema: [],
    messages: {
      cast:
        'This casts parsed JSON instead of checking it. Parse it with the agent contract schema from agent/src/types.ts or agent/src/types/protocol.ts (AGENTS.md#agent-wire-schemas).',
    },
  },
  create(context) {
    return {
      "TSAsExpression > CallExpression[callee.object.name='JSON'][callee.property.name='parse']"(node) {
        context.report({ node: node.parent, messageId: 'cast' });
      },
    };
  },
};

const MESSAGE_MATCH_METHODS = ['includes', 'startsWith', 'endsWith', 'match', 'search', 'indexOf', 'test'];

const isMessageMember = (node) =>
  node?.type === 'MemberExpression' &&
  ((node.property.type === 'Identifier' && node.property.name === 'message') ||
    (node.computed && node.property.type === 'Literal' && node.property.value === 'message'));

const MESSAGE_NORMALIZERS = ['toLowerCase', 'toUpperCase', 'trim'];

const isMessageLike = (node) =>
  isMessageMember(node) ||
  (node?.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    node.callee.property?.type === 'Identifier' &&
    MESSAGE_NORMALIZERS.includes(node.callee.property.name) &&
    isMessageMember(node.callee.object));

const noErrorMessageMatchingRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Classify a failure by a code or a typed field, never by matching error.message text.',
    },
    schema: [],
    messages: {
      messageMatch:
        'This classifies a failure by matching its message text, so a reword silently changes what the code does. Branch on a code or a typed field instead. Transport-level noise (socket teardown, connection loss) is the only exception: disable this rule on the line with the reason it is transport, not classification.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression' || callee.computed) return;
        const { property } = callee;
        if (property.type !== 'Identifier' || !MESSAGE_MATCH_METHODS.includes(property.name)) return;
        if (isMessageLike(callee.object) || node.arguments.some(isMessageLike)) {
          context.report({ node, messageId: 'messageMatch' });
        }
      },
    };
  },
};

const TAILWIND_ONLY_IMPORTS = {
  group: ['./*.css', '../*.css', '@/**/*.css', '!**/App.css'],
  message: 'TailwindCSS only. The single allowed stylesheet is src/App.css (AGENTS.md#tailwind-only).',
};

// Every rule that is on is an error. Existing findings live in eslint-suppressions.json (AGENTS.md#lint-suppressions).
const raiseWarning = (entry) => {
  if (entry === 'warn' || entry === 1) return 'error';
  if (Array.isArray(entry) && (entry[0] === 'warn' || entry[0] === 1)) return ['error', ...entry.slice(1)];
  return entry;
};
const asErrors = (config) =>
  config.rules
    ? { ...config, rules: Object.fromEntries(Object.entries(config.rules).map(([name, entry]) => [name, raiseWarning(entry)])) }
    : config;

const MODAL_PRIMITIVE_MESSAGE =
  'Use the Dialog, AlertDialog or Sheet wrapper from @/components/ui, which requires busy (AGENTS.md#modal-busy). The Base UI primitive skips it.';

const BUILD_VARIABLES = Object.keys(JSON.parse(readFileSync(new URL('./src/lib/config/build-env.json', import.meta.url), 'utf-8')));

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '.output/**',
      '.nitro/**',
      '.tanstack/**',
      'e2e-build/**',
      '**/dist/**',
      'coverage/**',
      'public/**',
      'src/routeTree.gen.ts',
    ],
  },

  asErrors(js.configs.recommended),
  ...tseslint.configs.recommendedTypeChecked.map(asErrors),

  {
    files: ['src/**/*.{ts,tsx}', 'scripts/**/*.ts', 'scripts/eslint-rules/*.d.mts', 'server/**/*.ts', 'e2e/**/*.ts', 'vite.config.ts', 'playwright.config.ts', 'playwright.auth.config.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    files: ['agent/src/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: `${import.meta.dirname}/agent` },
      globals: { ...globals.node },
    },
  },

  {
    files: ['src/**/*.{ts,tsx}'],
    ...asErrors(reactHooks.configs.flat.recommended),
  },
  ...pluginQuery.configs['flat/recommended'].map(asErrors),
  ...pluginRouter.configs['flat/recommended'].map(asErrors),

  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'no-restricted-imports': ['error', { patterns: [TAILWIND_ONLY_IMPORTS] }],
    },
  },

  // A later no-restricted-imports replaces the options above for these files, so it repeats the CSS pattern.
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/components/ui/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: '@base-ui/react', importNames: ['Dialog', 'AlertDialog', 'Drawer'], message: MODAL_PRIMITIVE_MESSAGE }],
          patterns: [
            TAILWIND_ONLY_IMPORTS,
            { group: ['@base-ui/react/dialog', '@base-ui/react/alert-dialog', '@base-ui/react/drawer'], message: MODAL_PRIMITIVE_MESSAGE },
          ],
        },
      ],
    },
  },

  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/**/__tests__/**', 'src/lib/test/**'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../*'],
              message: 'Use the @/ alias for src imports outside __tests__ (AGENTS.md#import-alias).',
            },
          ],
        },
      ],
    },
  },

  // Every block below that sets no-restricted-syntax replaces the options of the ones before it for its files,
  // so each one spreads the shared lists and lifts only its own exemptions (scripts/__tests__/restricted-syntax.test.ts).
  // WS mux seam at call sites: everything outside the seam files below goes
  // through the mux instead of owning a socket, frames, or keepalive timing.
  {
    files: ['src/**/*.{ts,tsx}', 'server/**/*.ts'],
    ignores: [
      '**/__tests__/**',
      'src/lib/mux/**',
      'src/lib/mock/**',
      'src/lib/test/**',
      'src/hooks/useContainerTerminal.ts',
      'src/lib/clients/agent-http.ts',
      'server/routes/api/docker-exec/**',
      'server/routes/api/mux.ts',
    ],
    rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS) },
  },
  {
    files: ['scripts/**/*.ts', 'vite.config.ts', 'playwright.config.ts'],
    ignores: ['**/__tests__/**'],
    rules: { 'no-restricted-syntax': restrictSyntax([...SOURCE_RESTRICTIONS, ...REPO_RESTRICTIONS]) },
  },
  { files: ['agent/src/**/*.ts'], ignores: ['**/__tests__/**'], rules: { 'no-restricted-syntax': restrictSyntax(REPO_RESTRICTIONS) } },
  { files: ['e2e/**/*.ts'], rules: { 'no-restricted-syntax': restrictSyntax([...SOURCE_RESTRICTIONS, ...E2E_RESTRICTIONS]) } },
  { files: ['src/lib/query-client.ts'], rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, QUERY_CLIENT_SINGLETON) } },
  { files: ['src/client.tsx'], rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, MOCK_LAYER_IMPORT) } },
  {
    files: ['src/hooks/useLightPaletteEffect.ts'],
    rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, COLOR_LITERAL) },
  },
  { files: ['src/components/ui/table.tsx'], rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, RAW_TABLE_ELEMENT) } },
  // The mux seam owns frame construction and its timing internals, and the mock
  // and test doubles emulate it, so only the socket and tripwire rules bind here.
  {
    files: ['src/lib/mux/**/*.{ts,tsx}'],
    ignores: ['**/__tests__/**', 'src/lib/mux/mux-connection.ts'],
    rules: {
      'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, WS_MUX_FRAME, WS_MUX_TIMING_LITERAL, WS_MUX_TIMING_CONST),
    },
  },
  {
    files: ['src/lib/mock/**/*.{ts,tsx}'],
    ignores: ['**/__tests__/**'],
    rules: {
      'no-restricted-syntax': restrictSyntax(
        APP_SOURCE_RESTRICTIONS,
        WS_MUX_FRAME,
        WS_MUX_TIMING_LITERAL,
        WS_MUX_TIMING_CONST,
        MOCK_LAYER_IMPORT,
      ),
    },
  },
  {
    files: ['src/lib/test/**/*.{ts,tsx}'],
    ignores: ['**/__tests__/**'],
    rules: {
      'no-restricted-syntax': restrictSyntax(
        APP_SOURCE_RESTRICTIONS,
        WS_MUX_FRAME,
        WS_MUX_TIMING_LITERAL,
        WS_MUX_TIMING_CONST,
        MOCK_LAYER_IMPORT,
        QUERY_CLIENT_SINGLETON,
      ),
    },
  },
  // mux-connection.ts is the sanctioned client WebSocket site and imports its
  // timing from keepalive.ts, so only the timing and tripwire rules bind here.
  {
    files: ['src/lib/mux/mux-connection.ts'],
    rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, WS_MUX_SOCKET, WS_MUX_FRAME) },
  },
  // agent-http.ts is the sanctioned server-to-agent socket seam: openAgentWebSocket
  // wraps Bun's WebSocket with the pinned per-host TLS certificate, so the socket
  // rule is lifted here while the rest still bind.
  {
    files: ['src/lib/clients/agent-http.ts'],
    rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, WS_MUX_SOCKET) },
  },
  // The exec terminal keeps a direct socket end to end (hook plus server bridge).
  {
    files: ['src/hooks/useContainerTerminal.ts', 'server/routes/api/docker-exec/**/*.ts'],
    ignores: ['**/__tests__/**'],
    rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, WS_MUX_SOCKET) },
  },
  // The server endpoint originates ack and event frames and imports its timing
  // from keepalive.ts, so only the socket, timing, and tripwire rules bind here.
  {
    files: ['server/routes/api/mux.ts'],
    rules: { 'no-restricted-syntax': restrictSyntax(APP_SOURCE_RESTRICTIONS, WS_MUX_FRAME) },
  },

  {
    files: ['**/__tests__/**/*.{ts,tsx}'],
    rules: { 'no-restricted-syntax': restrictSyntax(TEST_FILE_RESTRICTIONS) },
  },

  // ESLint 10 rejects redefining a plugin name for the same file, so every
  // local/ rule is registered in this one block; the rule blocks below only bind them.
  {
    files: ['src/**/*.{ts,tsx}', 'server/**/*.ts', 'agent/src/**/*.ts', 'scripts/**/*.{ts,js,mjs}'],
    plugins: {
      local: {
        rules: {
          'modal-busy': modalBusyRule,
          'endpoint-auth': endpointAuthRule,
          'env-list': envListRule,
          'no-error-message-matching': noErrorMessageMatchingRule,
          'agent-error-code': agentErrorCodeRule,
          'no-overwide-union': noOverwideUnionRule,
          'no-local-agent-schema': noLocalAgentSchemaRule,
          'no-agent-body-cast': noAgentBodyCastRule,
          'shared-pg-listener': sharedPgListenerRule,
        },
      },
    },
  },

  // Endpoint auth enforcement. Route files branch to route mode inside the rule via the filename check and everything else here is createServerFn mode.
  {
    files: ['src/**/*.{ts,tsx}', 'server/**/*.ts'],
    ignores: ['**/__tests__/**'],
    rules: { 'local/endpoint-auth': 'error' },
  },

  {
    files: ['src/**/*.{ts,tsx}', 'server/**/*.ts', 'agent/src/**/*.ts'],
    ignores: ['**/__tests__/**'],
    rules: { 'local/no-overwide-union': 'error' },
  },

  // Scope: scripts/** and vite.config.ts stay out until their matches have a code to branch on.
  {
    files: ['src/lib/**/*.{ts,tsx}', 'src/components/**/*.{ts,tsx}', 'agent/src/**/*.ts'],
    ignores: ['**/__tests__/**'],
    rules: { 'local/no-error-message-matching': 'error' },
  },

  {
    files: AGENT_WIRE_READERS,
    ignores: ['**/__tests__/**'],
    rules: { 'local/no-local-agent-schema': 'error', 'local/no-agent-body-cast': 'error' },
  },

  {
    files: ['src/**/*.tsx'],
    ignores: ['**/__tests__/**', 'src/components/ui/**'],
    rules: { 'local/modal-busy': 'error' },
  },

  // AGENTS.md#shared-pg-listener.
  {
    files: ['src/**/*.{ts,tsx}', 'server/**/*.ts', 'agent/src/**/*.ts', 'scripts/**/*.{ts,js,mjs}'],
    ignores: ['**/__tests__/**', 'src/lib/database/pg-listener.ts'],
    rules: { 'local/shared-pg-listener': 'error' },
  },

  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/__tests__/**'],
    plugins: { 'better-tailwindcss': betterTailwind },
    settings: {
      'better-tailwindcss': {
        entryPoint: 'src/App.css',
        selectors: { extends: CLASS_STRING_SELECTORS },
      },
    },
    rules: { 'better-tailwindcss/no-unknown-classes': 'error' },
  },

  // AGENTS.md#env-list.
  {
    files: ['src/**/*.{ts,tsx}', 'server/**/*.ts', 'agent/src/**/*.ts'],
    ignores: ['**/__tests__/**', 'src/lib/test/**', 'agent/src/lib/env.ts'],
    rules: { 'local/env-list': ['error', { buildVariables: BUILD_VARIABLES }] },
  },

  // A stale eslint-disable is enforcement that reads as done, so it fails the build instead of warning.
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },

  // AGENTS.md#console-usage.
  {
    files: ['src/**/*.{ts,tsx}', 'agent/src/**/*.ts'],
    rules: { 'no-console': ['error', { allow: ['error', 'info', 'warn'] }] },
  },
  {
    files: ['server/**/*.ts'],
    ignores: ['**/__tests__/**'],
    rules: { 'no-console': ['error', { allow: ['error', 'info', 'warn'] }] },
  },

  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    rules: {
      'prefer-const': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/no-duplicate-type-constituents': 'error',
      '@typescript-eslint/return-await': ['error', 'always'],
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',

      'no-empty': 'error',
      'no-useless-assignment': 'error',
      'preserve-caught-error': 'error',
      'require-yield': 'error',
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/no-redundant-type-constituents': 'error',
      '@typescript-eslint/no-require-imports': 'error',
      '@typescript-eslint/no-this-alias': 'error',
      '@typescript-eslint/no-unsafe-function-type': 'error',
      '@typescript-eslint/prefer-promise-reject-errors': 'error',
      '@typescript-eslint/restrict-template-expressions': 'error',

      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-empty-function': 'error',
      '@typescript-eslint/unbound-method': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/only-throw-error': 'error',

      '@typescript-eslint/no-deprecated': 'error',
      '@typescript-eslint/no-generated-empty-object-type': 'error',
      '@typescript-eslint/no-mixed-enums': 'error',
      '@typescript-eslint/no-non-null-asserted-nullish-coalescing': 'error',
      '@typescript-eslint/no-unnecessary-template-expression': 'error',
      '@typescript-eslint/prefer-literal-enum-member': 'error',
      '@typescript-eslint/prefer-reduce-type-parameter': 'error',
      '@typescript-eslint/prefer-return-this-type': 'error',
      '@typescript-eslint/related-getter-setter-pairs': 'error',
      '@typescript-eslint/unified-signatures': 'error',
      '@typescript-eslint/adjacent-overload-signatures': 'error',
      '@typescript-eslint/ban-tslint-comment': 'error',
      '@typescript-eslint/class-literal-property-style': 'error',
      '@typescript-eslint/consistent-type-assertions': 'error',
      '@typescript-eslint/no-confusing-non-null-assertion': 'error',
      '@typescript-eslint/prefer-find': 'error',
      '@typescript-eslint/prefer-function-type': 'error',
      '@typescript-eslint/no-unsafe-enum-assignment': 'error',
      '@typescript-eslint/no-unnecessary-boolean-literal-compare': 'error',
      '@typescript-eslint/no-unnecessary-type-parameters': 'error',
      '@typescript-eslint/no-useless-default-assignment': 'error',
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'error',
      '@typescript-eslint/no-extraneous-class': 'error',
      '@typescript-eslint/no-useless-constructor': 'error',
      '@typescript-eslint/no-misused-spread': 'error',
      '@typescript-eslint/no-invalid-void-type': 'error',
      '@typescript-eslint/no-meaningless-void-operator': 'error',
      '@typescript-eslint/consistent-generic-constructors': 'error',
      '@typescript-eslint/consistent-indexed-object-style': 'error',
      '@typescript-eslint/prefer-includes': 'error',
      '@typescript-eslint/prefer-for-of': 'error',
      '@typescript-eslint/prefer-string-starts-ends-with': 'error',
      '@typescript-eslint/prefer-regexp-exec': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },

  // Test stubs and expect(obj.method) are the normal shape of a test, not a finding.
  {
    files: ['**/__tests__/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  // Binds local/agent-error-code for agent route modules; the rule itself is
  // registered once in the shared local plugin block above.
  {
    files: ['agent/src/routes/**/*.ts'],
    rules: { 'local/agent-error-code': 'error' },
  },

  // Must stay last so it wins over the rule blocks above. No tsconfig reaches these files:
  // the root tsconfig's `**/*.ts` skips dot-directories and .js is outside `include`, so a
  // type-aware rule here is a hard crash rather than a finding.
  {
    files: ['**/*.{js,mjs,cjs}', '.github/**/*.ts'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: { globals: { ...globals.node } },
  },
);
