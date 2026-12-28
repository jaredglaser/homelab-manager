const LISTS = 'src/lib/config/env.ts (web and worker) or agent/src/env.ts (agent)';

const nameOf = (node, computed) => {
  if (!computed && node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};

const unwrap = (node) => {
  let current = node;
  while (['TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'ChainExpression'].includes(current?.type)) current = current.expression;
  return current;
};

const RUNTIME_MODULES = ['process', 'node:process', 'bun'];

const isRuntime = (node) => {
  const object = unwrap(node);
  if (object?.type === 'AwaitExpression') return object.argument.type === 'ImportExpression' && RUNTIME_MODULES.includes(object.argument.source.value);
  if (object?.type === 'Identifier') return object.name === 'process' || object.name === 'Bun';
  return object?.type === 'MemberExpression' && ['process', 'Bun'].includes(nameOf(object.property, object.computed));
};

const wrapperOf = (node) => {
  let current = node;
  while (current.parent.type.startsWith('TS') && current.parent.expression === current) current = current.parent;
  return current;
};

const isPassedOn = (node, sourceCode) => {
  const value = wrapperOf(node);
  const { parent } = value;
  if (parent.type === 'Property') return parent.value === value && nameOf(parent.key, parent.computed) === 'env';
  if (parent.type === 'CallExpression') return parent.arguments.includes(value);
  if (parent.type !== 'VariableDeclarator' || parent.id.type !== 'Identifier' || parent.parent.parent.type === 'ExportNamedDeclaration') return false;
  const [variable] = sourceCode.getDeclaredVariables(parent);
  return variable.references.every(({ init, identifier }) => init || isPassedOn(identifier, sourceCode));
};

const isImportMeta = (node) => unwrap(node)?.type === 'MetaProperty';

export const envListRule = {
  meta: {
    type: 'problem',
    docs: { description: 'Environment variables are read through the lists in src/lib/config/env.ts and agent/src/env.ts.' },
    schema: [{ type: 'object', properties: { buildVariables: { type: 'array', items: { type: 'string' } } }, required: ['buildVariables'], additionalProperties: false }],
    messages: {
      direct: `Read environment variables through serverEnv or agentEnv, so each has one default, one parser and a line in .env.example. Add a new one to ${LISTS} (AGENTS.md#env-list).`,
      whole: 'wholeEnv() is only for spreading into the environment of a child process. Read a variable through agentEnv (AGENTS.md#env-list).',
      build: 'import.meta.env is only for the build variables in src/lib/config/build-env.json, written as import.meta.env.NAME so Vite can replace it. Read any other variable through serverEnv or agentEnv (AGENTS.md#env-list).',
    },
  },
  create(context) {
    const buildVariables = new Set(context.options[0].buildVariables);
    const checkPattern = (node, pattern, value) => {
      if (pattern.type !== 'ObjectPattern' || !value) return;
      const takesEnv = pattern.properties.some((property) => property.type === 'RestElement' || nameOf(property.key, property.computed) === 'env');
      if (!takesEnv) return;
      if (isRuntime(value)) context.report({ node, messageId: 'direct' });
      if (isImportMeta(value)) context.report({ node, messageId: 'build' });
    };
    return {
      MemberExpression(node) {
        if (nameOf(node.property, node.computed) !== 'env') return;
        if (isRuntime(node.object)) context.report({ node, messageId: 'direct' });
        if (!isImportMeta(node.object)) return;
        const { parent } = node;
        const isListed = parent.type === 'MemberExpression' && parent.object === node && !parent.computed && buildVariables.has(parent.property.name);
        if (!isListed) context.report({ node, messageId: 'build' });
      },
      VariableDeclarator: (node) => checkPattern(node, node.id, node.init),
      AssignmentExpression: (node) => checkPattern(node, node.left, node.right),
      AssignmentPattern: (node) => checkPattern(node, node.left, node.right),
      "ImportSpecifier[imported.name='wholeEnv'][local.name!='wholeEnv']"(node) {
        context.report({ node, messageId: 'whole' });
      },
      ImportDeclaration(node) {
        if (!RUNTIME_MODULES.includes(node.source.value)) return;
        const takesEnv = node.specifiers.some((specifier) =>
          specifier.type === 'ImportSpecifier' ? nameOf(specifier.imported, false) === 'env' : specifier.local.name !== 'process',
        );
        if (takesEnv) context.report({ node, messageId: 'direct' });
      },
      ExportNamedDeclaration(node) {
        if (!RUNTIME_MODULES.includes(node.source?.value)) return;
        if (node.specifiers.some((specifier) => nameOf(specifier.local, false) === 'env')) context.report({ node, messageId: 'direct' });
      },
      "CallExpression[callee.name='wholeEnv']"(node) {
        const { parent } = node;
        if (parent.type !== 'SpreadElement' || !isPassedOn(parent.parent, context.sourceCode)) context.report({ node, messageId: 'whole' });
      },
    };
  },
};
