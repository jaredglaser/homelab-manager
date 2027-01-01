import { describe, expect, it } from 'bun:test';
import { copiesValuesIntoContainers, parseBracedNames, parseEnvNames, parseVariables } from '../parse-variables';

describe('parseVariables', () => {
  it('detects simple variable references', () => {
    const content = 'image: ${MY_IMAGE}\nport: ${MY_PORT}';
    expect(parseVariables(content)).toEqual(['MY_IMAGE', 'MY_PORT']);
  });

  it('detects variables with defaults', () => {
    const content = 'image: ${APP_IMAGE:-myapp:latest}';
    expect(parseVariables(content)).toEqual(['APP_IMAGE']);
  });

  it('deduplicates variables', () => {
    const content = '${VAR}\n${VAR}\n${VAR}';
    expect(parseVariables(content)).toEqual(['VAR']);
  });

  it('returns empty array for no variables', () => {
    expect(parseVariables('image: nginx:latest')).toEqual([]);
  });

  it('sorts variables alphabetically', () => {
    const content = '${ZEBRA}\n${ALPHA}\n${MIDDLE}';
    expect(parseVariables(content)).toEqual(['ALPHA', 'MIDDLE', 'ZEBRA']);
  });

  it('matches lowercase and mixed-case variable names', () => {
    const content = '${lowercase}\n${Mixed_Case}\n${UPPER}';
    expect(parseVariables(content)).toEqual(['lowercase', 'Mixed_Case', 'UPPER']);
  });

  it('finds $NAME without braces', () => {
    expect(parseVariables('image: $REGISTRY/app:$TAG')).toEqual(['REGISTRY', 'TAG']);
  });

  it('takes $$ for an escaped dollar sign, not for a variable', () => {
    expect(parseVariables('$$NAME $${NAME} $${NAME:-x}')).toEqual([]);
    expect(parseVariables('$$$REAL $$$${NOT}')).toEqual(['REAL']);
  });

  it('finds a variable inside the default of another', () => {
    expect(parseVariables('${A:-${B}} ${C:-$D} ${E:-$$F}')).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('ignores a reference that is not closed or not valid', () => {
    expect(parseVariables('${OPEN\n${BAD!}')).toEqual([]);
  });

  it('finds names listed under environment without a value, in both forms', () => {
    const content = [
      'services:',
      '  a:',
      '    environment:',
      '      - LISTED',
      '      - SET=value',
      '      - EMPTY=',
      '  b:',
      '    environment:',
      '      MAPPED:',
      '      OTHER: value',
      '      BLANK: ""',
      '  c:',
      '    image: nginx',
    ].join('\n');
    expect(parseVariables(content)).toEqual(['LISTED', 'MAPPED']);
  });

  it.each(['secrets', 'configs'])('finds the name after environment in the top-level %s', (section) => {
    const content = [
      'services:',
      '  a:',
      `    ${section}: [from_variable, from_file]`,
      `${section}:`,
      '  from_variable:',
      '    environment: LISTED',
      '  from_file:',
      '    file: ./text',
      '  elsewhere:',
      '    external: true',
    ].join('\n');
    expect(parseVariables(content)).toEqual(['LISTED']);
  });

  it.each([
    ['a name that cannot be a variable', 'secrets:\n  a:\n    environment: my.name'],
    ['a number', 'secrets:\n  a:\n    environment: 5'],
    ['an entry without content', 'secrets:\n  a:\nconfigs:'],
    ['a list', 'secrets:\n  - environment: NAME'],
    ['a section inside a service', 'services:\n  a:\n    secrets:\n      b:\n        environment: NAME'],
  ])('ignores %s in secrets and configs', (_what, content) => {
    expect(parseVariables(content)).toEqual([]);
  });

  it('finds a listed name that comes from a YAML anchor', () => {
    const content = 'x-env: &env\n  SHARED:\nservices:\n  a:\n    environment:\n      <<: *env\n      OWN: x';
    expect(parseVariables(content)).toEqual(['SHARED']);
  });

  it('ignores a listed name that cannot be a variable', () => {
    expect(parseVariables('services:\n  a:\n    environment:\n      - my.name\n      - 1ST\n      - 5')).toEqual([]);
  });

  it.each([
    ['the tags of Compose', 'services:\n  a:\n    ports: !reset []\n    environment: !override\n      - LISTED'],
    ['!!binary and !!timestamp', 'services:\n  a:\n    labels:\n      x: !!binary aGk=\n      y: !!timestamp 2026-01-01\n    environment:\n      - LISTED'],
    ['several YAML documents', 'services:\n  a:\n    image: x\n---\nservices:\n  a:\n    environment:\n      - LISTED'],
  ])('finds a listed name in a file with %s', (_what, content) => {
    expect(parseVariables(content)).toEqual(['LISTED']);
  });

  it('still finds references in content that is not valid YAML', () => {
    expect(parseVariables('services:\n  a: [${BRACED}, $BARE\n b: }')).toEqual(['BARE', 'BRACED']);
  });

  it.each(['services:', 'services: text', 'services:\n  a:', '- a', 'text', '5'])('handles %j', (content) => {
    expect(parseVariables(content)).toEqual([]);
  });

  it('ignores variables starting with a digit', () => {
    const content = '${1BAD_VAR}';
    expect(parseVariables(content)).toEqual([]);
  });

  it('handles variables with underscores at start', () => {
    const content = '${_PRIVATE}\n${__DOUBLE}';
    expect(parseVariables(content)).toEqual(['__DOUBLE', '_PRIVATE']);
  });

  it('handles complex defaults with colons and slashes', () => {
    const content = '${DB_URL:-postgres://user:pass@host:5432/db}';
    expect(parseVariables(content)).toEqual(['DB_URL']);
  });

  it('handles empty content', () => {
    expect(parseVariables('')).toEqual([]);
  });

  it('handles multiple variables on the same line', () => {
    const content = '${HOST}:${PORT}';
    expect(parseVariables(content)).toEqual(['HOST', 'PORT']);
  });
});

describe('parseBracedNames', () => {
  it('finds names in braces, escaped ones too, and no others', () => {
    expect(parseBracedNames('${A} $${B} ${C:-${D-x}} $E $$F')).toEqual(new Set(['A', 'B', 'C']));
  });
});

describe('copiesValuesIntoContainers', () => {
  it.each([
    ['a secret from a variable', 'secrets:\n  s:\n    environment: PW', true],
    ['a config from a variable', 'configs:\n  c:\n    environment: CONF', true],
    ['a config with its text in the file', 'configs:\n  c:\n    content: "pw=${PW}"', true],
    ['files and external entries', 'secrets:\n  s:\n    file: ./s\nconfigs:\n  c:\n    external: true', false],
    ['only environment variables', 'services:\n  a:\n    environment:\n      - PW', false],
    ['invalid YAML', 'secrets: [', false],
  ])('%s', (_what, content, expected) => {
    expect(copiesValuesIntoContainers(content)).toBe(expected);
  });
});

describe('parseEnvNames', () => {
  it('keeps names in braces in the order of the text, before all others', () => {
    expect(parseEnvNames('$A ${Z} ${M:-x} $${K} ${Z}')).toEqual(['Z', 'M', 'K', 'A']);
  });

  it('puts names from secrets and configs after the names in braces', () => {
    const content = 'services:\n  a:\n    image: ${Z}\nsecrets:\n  s:\n    environment: B\nconfigs:\n  c:\n    environment: A';
    expect(parseEnvNames(content)).toEqual(['Z', 'A', 'B']);
  });

  it('adds names used only as $${NAME} to the variables', () => {
    const content = '$${ESCAPED} $$PLAIN ${B:-${INNER}} $A';
    expect(parseVariables(content)).toEqual(['A', 'B', 'INNER']);
    expect(parseEnvNames(content)).toEqual(['ESCAPED', 'B', 'A', 'INNER']);
  });
});
