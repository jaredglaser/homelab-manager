import { CORE_SCHEMA, loadAll, mergeTag } from 'js-yaml';

/** `$$` is Compose's way to write a plain dollar sign. It has to match first, or `$${NAME}` and `$$NAME` would count as variables. */
const REFERENCE_REGEX = /\$\$|\$(?:\{([A-Za-z_]\w*)(?=[}:?+-])|([A-Za-z_]\w*))/g;
const BRACED_REGEX = /\$\{([A-Za-z_]\w*)(?:[:?+-][^}]*)?\}/g;
const VARIABLE_NAME_REGEX = /^[A-Za-z_]\w*$/;
const COMPOSE_SCHEMA = CORE_SCHEMA.withTags(mergeTag);
/** Tags that Compose accepts in YAML. They are removed before parsing, because the YAML parser refuses a tag it does not know. */
const COMPOSE_TAG_REGEX = /!(?:reset|override|!binary|!timestamp)\b/g;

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
 * The variables of a compose file, sorted: every `$NAME` and `${NAME}` in the text, and every name that a service
 * lists under `environment` without a value. A name listed that way under `build.args` is not found.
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
 * Names in braces: `${NAME}`, forms with a default such as `${NAME:-x}`, and `$${NAME}`, which Compose passes to
 * the container as text. A name inside the default of another, such as `B` in `${A:-${B}}`, is not included.
 */
export function parseBracedNames(content: string): Set<string> {
  return new Set(Array.from(content.matchAll(BRACED_REGEX), ([, name]) => name));
}

/**
 * Names whose stored values a deploy writes to the stack's `.env` file. These are the variables, and also names
 * used only as `$${NAME}`: a container with `env_file: .env` gets every name in that file and may read it itself.
 * Names in braces come first, in the order of the text. Another order would change the hash of the `.env` content, and
 * the next push would deploy a stack in which nothing changed.
 */
export function parseEnvNames(content: string): string[] {
  return Array.from(new Set([...parseBracedNames(content), ...parseVariables(content)]));
}
