import { describe, it, expect } from 'bun:test';
import ts from 'typescript';
import type { Role } from '@/lib/auth/types';

const SIGNED_OUT = 'signed out';

type Method = 'GET' | 'POST';
type Declared = { method: Method | 'unset'; roles: readonly string[] | typeof SIGNED_OUT };

const EXPECTED: Record<string, { method: Method; roles: readonly Role[] | typeof SIGNED_OUT }> = {
  'src/data/auth.functions.tsx:getRoleMapping': { method: 'GET', roles: ['admin'] },
  'src/data/auth.functions.tsx:getSession': { method: 'GET', roles: SIGNED_OUT },
  'src/data/auth.functions.tsx:listSessions': { method: 'GET', roles: ['admin'] },
  'src/data/auth.functions.tsx:listUsers': { method: 'GET', roles: ['admin'] },
  'src/data/auth.functions.tsx:revokeAllUserSessions': { method: 'POST', roles: ['admin'] },
  'src/data/auth.functions.tsx:revokeSession': { method: 'POST', roles: ['admin'] },
  'src/data/docker/functions.tsx:clearContainerIcon': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/docker/functions.tsx:controlContainer': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/docker/functions.tsx:getContainerHistory': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/docker/functions.tsx:getDockerEntityIcons': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/docker/functions.tsx:getHistoricalDockerStats': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/docker/functions.tsx:updateContainerIcon': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/git-tokens.functions.tsx:createGitToken': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/git-tokens.functions.tsx:listGitTokens': { method: 'GET', roles: ['admin', 'operator'] },
  'src/data/git-tokens.functions.tsx:revokeGitToken': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/hosts/functions.tsx:checkHostHealth': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/hosts/functions.tsx:createPendingHost': { method: 'POST', roles: ['admin'] },
  'src/data/hosts/functions.tsx:getHostPublicJwk': { method: 'GET', roles: ['admin'] },
  'src/data/hosts/functions.tsx:listAgentsInventory': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/hosts/functions.tsx:removeHost': { method: 'POST', roles: ['admin'] },
  'src/data/hosts/functions.tsx:rotateHostKeypair': { method: 'POST', roles: ['admin'] },
  'src/data/hosts/functions.tsx:rotateHostTls': { method: 'POST', roles: ['admin'] },
  'src/data/hosts/functions.tsx:updateAgent': { method: 'POST', roles: ['admin'] },
  'src/data/hosts/functions.tsx:updateHost': { method: 'POST', roles: ['admin'] },
  'src/data/proxmox/functions.tsx:getHistoricalProxmoxStats': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/proxmox/functions.tsx:listProxmoxConnections': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/proxmox/functions.tsx:removeProxmoxConnection': { method: 'POST', roles: ['admin'] },
  'src/data/proxmox/functions.tsx:saveProxmoxConnection': { method: 'POST', roles: ['admin'] },
  'src/data/proxmox/functions.tsx:testProxmoxConnection': { method: 'POST', roles: ['admin'] },
  'src/data/settings/functions.tsx:updateSetting': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/settings/functions.tsx:updateUserSetting': { method: 'POST', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:checkImageUpdates': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:controlStack': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:createStack': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:deleteStack': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:deleteVariable': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:ensureVariablesExist': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:getDeployHistory': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:getImageChangelog': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:getImageUpdateInfo': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:getStackDetail': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:getStackVariableValues': { method: 'GET', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:listManagedHostNames': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:listStacks': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/stacks/functions.tsx:rejectDeploy': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:resolveDrift': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:resumeDeploy': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:saveComposeFile': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:scanDrift': { method: 'GET', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:setVariableValue': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:triggerDeploy': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/stacks/functions.tsx:updateStackSettings': { method: 'POST', roles: ['admin', 'operator'] },
  'src/data/zfs/functions.tsx:confirmZfsNodeHostKey': { method: 'POST', roles: ['admin'] },
  'src/data/zfs/functions.tsx:createZfsNode': { method: 'POST', roles: ['admin'] },
  'src/data/zfs/functions.tsx:getHistoricalZFSStats': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/zfs/functions.tsx:getZfsLastSample': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/zfs/functions.tsx:getZfsNodeSetupScript': { method: 'GET', roles: ['admin'] },
  'src/data/zfs/functions.tsx:listZfsNodes': { method: 'GET', roles: ['admin', 'operator', 'viewer'] },
  'src/data/zfs/functions.tsx:removeZfsNode': { method: 'POST', roles: ['admin'] },
  'src/data/zfs/functions.tsx:scanZfsNodeHostKey': { method: 'POST', roles: ['admin'] },
  'src/data/zfs/functions.tsx:verifyZfsNode': { method: 'POST', roles: ['admin', 'operator'] },
};

const repoRoot = `${import.meta.dir}/../../../..`;

function chainCalls(declaration: ts.VariableDeclaration): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  if (declaration.initializer) visit(declaration.initializer);
  return calls;
}

function calleeName(call: ts.CallExpression): string | null {
  if (ts.isIdentifier(call.expression)) return call.expression.text;
  if (ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
  return null;
}

function declaredMethod(call: ts.CallExpression): Declared['method'] {
  const options = call.arguments.at(0);
  if (!options || !ts.isObjectLiteralExpression(options)) return 'unset';
  for (const prop of options.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) continue;
    if (prop.name.text !== 'method') continue;
    let value = prop.initializer;
    while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
    if (ts.isStringLiteral(value) && (value.text === 'GET' || value.text === 'POST')) return value.text;
  }
  return 'unset';
}

async function declaredMethodsAndRoles(): Promise<Record<string, Declared>> {
  const found: Record<string, Declared> = {};
  for await (const path of new Bun.Glob('src/**/*.{ts,tsx}').scan(repoRoot)) {
    if (path.includes('/__tests__/')) continue;
    const text = await Bun.file(`${repoRoot}/${path}`).text();
    if (!text.includes('createServerFn(')) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node)) {
        const calls = chainCalls(node);
        const serverFnCall = calls.find((call) => calleeName(call) === 'createServerFn');
        if (serverFnCall) {
          const roleCalls = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'roleMiddleware');
          found[`${path}:${node.name.getText(source)}`] = {
            method: declaredMethod(serverFnCall),
            roles: roleCalls.length === 0
              ? SIGNED_OUT
              : roleCalls.flatMap((call) => call.arguments.map((arg) => (ts.isStringLiteral(arg) ? arg.text : arg.getText(source)))),
          };
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

describe('server function methods and roles', () => {
  it('match the reviewed list, so a new function or a method or role change updates this table in the same PR', async () => {
    expect(await declaredMethodsAndRoles()).toEqual(EXPECTED);
  });

  it('reads a method in every form local/endpoint-auth accepts, and nothing else', () => {
    const methodOf = (options: string) => {
      const source = ts.createSourceFile('fixture.ts', `createServerFn(${options})`, ts.ScriptTarget.Latest, true);
      const statement = source.statements[0] as ts.ExpressionStatement;
      return declaredMethod(statement.expression as ts.CallExpression);
    };
    expect(methodOf("{ method: 'GET' }")).toBe('GET');
    expect(methodOf("{ method: 'POST' as const }")).toBe('POST');
    expect(methodOf("{ method: 'POST' satisfies Method }")).toBe('POST');
    expect(methodOf("{ 'method': 'POST' }")).toBe('POST');
    expect(methodOf("{ ['method']: 'POST' }")).toBe('unset');
    expect(methodOf("{ method: 'post' }")).toBe('unset');
    expect(methodOf('{ method: someMethod }')).toBe('unset');
    expect(methodOf('{ method }')).toBe('unset');
    expect(methodOf('')).toBe('unset');
  });
});
