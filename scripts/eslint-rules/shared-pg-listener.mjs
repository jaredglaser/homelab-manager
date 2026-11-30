const LISTEN_STATEMENT = /(?:^|;)\s*LISTEN\s/i;

const templateText = (node) => node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('x');

const isNotificationSubscription = (node) =>
  node.callee.type === 'MemberExpression' &&
  !node.callee.computed &&
  node.callee.property.type === 'Identifier' &&
  node.callee.property.name === 'on' &&
  node.arguments[0]?.type === 'Literal' &&
  node.arguments[0].value === 'notification';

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
    return {
      Literal(node) {
        if (typeof node.value === 'string' && LISTEN_STATEMENT.test(node.value)) context.report({ node, messageId: 'listen' });
      },
      TemplateLiteral(node) {
        if (LISTEN_STATEMENT.test(templateText(node))) context.report({ node, messageId: 'listen' });
      },
      CallExpression(node) {
        if (isNotificationSubscription(node)) context.report({ node, messageId: 'listen' });
      },
    };
  },
};
