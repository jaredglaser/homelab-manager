const HOLE = '\u0000';

const STATEMENT_START = String.raw`(?:^|;|\u0000)(?:\s|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)*`;
const KEYWORD = String.raw`(?:LISTEN|listen)`;
const CHANNEL = String.raw`(?:\s+(?:[A-Za-z_][\w$]*|"(?:[^"]|"")+"|\u0000)|\u0000)`;
const STATEMENT_END = String.raw`\s*(?:;|--|/\*|\u0000|$)`;
// Prose such as 'Listen address' has the same shape as a statement, so the keyword must be all upper or all lower case.
const LISTEN_STATEMENT = new RegExp(`${STATEMENT_START}${KEYWORD}${CHANNEL}${STATEMENT_END}`);

const HANDLER_METHODS = new Set(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']);

function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked ?? '';
  return null;
}

function text(node) {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : HOLE;
  if (node.type === 'TemplateLiteral') return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(HOLE);
  if (node.type === 'BinaryExpression' && node.operator === '+') return text(node.left) + text(node.right);
  return HOLE;
}

const isConcat = (node) => node?.type === 'BinaryExpression' && node.operator === '+';

function methodName(callee) {
  if (callee.type !== 'MemberExpression') return null;
  if (!callee.computed) return callee.property.type === 'Identifier' ? callee.property.name : null;
  return staticString(callee.property);
}

export const sharedPgListenerRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'A Postgres LISTEN, or a handler for its notifications, only in src/lib/database/pg-listener.ts.',
    },
    schema: [],
    messages: {
      listen:
        'Listen through listenWithReconnect (src/lib/database/pg-listener.ts), which reconnects and resyncs after a database restart. A LISTEN of its own stops hearing changes once the connection drops.',
    },
  },
  create(context) {
    const check = (node) => {
      if (LISTEN_STATEMENT.test(text(node))) context.report({ node, messageId: 'listen' });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string' && !isConcat(node.parent)) check(node);
      },
      TemplateLiteral(node) {
        if (!isConcat(node.parent)) check(node);
      },
      BinaryExpression(node) {
        if (isConcat(node) && !isConcat(node.parent)) check(node);
      },
      CallExpression(node) {
        const name = methodName(node.callee);
        if (name !== null && HANDLER_METHODS.has(name) && staticString(node.arguments[0]) === 'notification') {
          context.report({ node, messageId: 'listen' });
        }
      },
    };
  },
};
