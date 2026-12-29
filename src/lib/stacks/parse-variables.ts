import { CORE_SCHEMA, load, mergeTag } from 'js-yaml';

/** `$$` comes first because it is Compose's escaped dollar sign: `$${NAME}` and `$$NAME` name no variable. */
const REFERENCE_REGEX = /\$\$|\$(?:\{([A-Za-z_]\w*)(?=[}:?+-])|([A-Za-z_]\w*))/g;
const VARIABLE_NAME_REGEX = /^[A-Za-z_]\w*$/;
const COMPOSE_SCHEMA = CORE_SCHEMA.withTags(mergeTag);

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function namesWithoutValue(environment: unknown): string[] {
  if (Array.isArray(environment)) return environment.filter((entry) => typeof entry === 'string');
  if (!isMapping(environment)) return [];
  return Object.keys(environment).filter((name) => environment[name] === null);
}

/**
 * Names that a service lists under `environment` without a value (`- NAME` or `NAME:`).
 * Compose passes such a name on only when it is set, so an empty value differs from none.
 * Content that is not valid YAML has none.
 */
export function parseListedVariables(content: string): Set<string> {
  let compose: unknown;
  try {
    compose = load(content, { schema: COMPOSE_SCHEMA });
  } catch {
    return new Set();
  }
  const services = isMapping(compose) && isMapping(compose.services) ? Object.values(compose.services) : [];
  const names = services.flatMap((service) => (isMapping(service) ? namesWithoutValue(service.environment) : []));
  return new Set(names.filter((name) => VARIABLE_NAME_REGEX.test(name)));
}

/** Every variable a compose file takes from outside, sorted: `$NAME`, `${NAME}` in all its forms, and names listed without a value. */
export function parseVariables(content: string): string[] {
  const names = parseListedVariables(content);
  for (const [, braced, bare] of content.matchAll(REFERENCE_REGEX)) {
    const name = braced || bare;
    if (name) names.add(name);
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}
