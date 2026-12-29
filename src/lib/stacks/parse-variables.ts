import { CORE_SCHEMA, loadAll, mergeTag } from 'js-yaml';

/** `$$` is Compose's way to write a plain dollar sign. It has to match first, or `$${NAME}` and `$$NAME` would count as variables. */
const REFERENCE_REGEX = /\$\$|\$(?:\{([A-Za-z_]\w*)(?=[}:?+-])|([A-Za-z_]\w*))/g;
const BRACED_REGEX = /\$\{([A-Za-z_]\w*)(?:[:?+-][^}]*)?\}/g;
const VARIABLE_NAME_REGEX = /^[A-Za-z_]\w*$/;
const COMPOSE_SCHEMA = CORE_SCHEMA.withTags(mergeTag);
/** Tags that Compose adds to YAML. They are removed before parsing, because the YAML parser refuses a tag it does not know. */
const COMPOSE_TAG_REGEX = /!(?:reset|override)\b/g;

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function namesWithoutValue(environment: unknown): string[] {
  if (Array.isArray(environment)) return environment.filter((entry) => typeof entry === 'string');
  if (!isMapping(environment)) return [];
  return Object.keys(environment).filter((name) => environment[name] === null);
}

/** Names that a service lists under `environment` without a value: `- NAME` or `NAME:`. */
function parseListedNames(content: string): string[] {
  let documents: unknown[];
  try {
    documents = loadAll(content.replaceAll(COMPOSE_TAG_REGEX, ''), { schema: COMPOSE_SCHEMA });
  } catch {
    return [];
  }
  return documents
    .flatMap((compose) => (isMapping(compose) && isMapping(compose.services) ? Object.values(compose.services) : []))
    .flatMap((service) => (isMapping(service) ? namesWithoutValue(service.environment) : []))
    .filter((name) => VARIABLE_NAME_REGEX.test(name));
}

/**
 * The variables of a compose file, sorted: `$NAME`, `${NAME}` in all its forms, and names listed under a
 * service's `environment` without a value. Names under `build.args`, `secrets` and `configs` are not found.
 */
export function parseVariables(content: string): string[] {
  const names = new Set(parseListedNames(content));
  for (const [, braced, bare] of content.matchAll(REFERENCE_REGEX)) {
    const name = braced || bare;
    if (name) names.add(name);
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

/**
 * Names written as `${NAME}` or `$${NAME}`. Compose does not replace the second form, but the container may
 * still need the variable: a service with `env_file: .env` gets every name in that file. Stacks rely on both
 * forms being written to `.env`, even with an empty value, so leaving one out changes a running container.
 */
export function parseBracedNames(content: string): Set<string> {
  return new Set(Array.from(content.matchAll(BRACED_REGEX), ([, name]) => name));
}
