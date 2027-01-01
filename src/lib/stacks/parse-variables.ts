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

function nameInEnvironment(definition: unknown): string[] {
  return isMapping(definition) && typeof definition.environment === 'string' ? [definition.environment] : [];
}

function valuesOf(mapping: unknown): unknown[] {
  return isMapping(mapping) ? Object.values(mapping) : [];
}

function parseDocuments(content: string): Record<string, unknown>[] {
  try {
    return loadAll(content.replaceAll(COMPOSE_TAG_REGEX, ''), { schema: COMPOSE_SCHEMA }).filter(isMapping);
  } catch {
    return [];
  }
}

function secretsAndConfigs(compose: Record<string, unknown>): unknown[] {
  return [...valuesOf(compose.secrets), ...valuesOf(compose.configs)];
}

/**
 * Names that Compose looks up without a `$`: the ones a service lists under `environment` without a value (`- NAME` or
 * `NAME:`), and `environment: NAME` of an entry under the top-level `secrets` or `configs`.
 */
function parseListedNames(content: string): string[] {
  return parseDocuments(content)
    .flatMap((compose) => [
      ...valuesOf(compose.services).flatMap((service) => (isMapping(service) ? namesWithoutValue(service.environment) : [])),
      ...secretsAndConfigs(compose).flatMap(nameInEnvironment),
    ])
    .filter((name) => VARIABLE_NAME_REGEX.test(name));
}

/**
 * Whether the top-level `secrets` or `configs` hold a value that Compose copies into the containers, from `environment`
 * or `content`. Compose does not notice when such a value changes: the container keeps running with the old one.
 */
export function copiesValuesIntoContainers(content: string): boolean {
  return parseDocuments(content)
    .flatMap(secretsAndConfigs)
    .some((definition) => isMapping(definition) && (typeof definition.environment === 'string' || typeof definition.content === 'string'));
}

/**
 * The variables of a compose file, sorted. These are the names that Compose replaces with a value (`$NAME` and
 * `${NAME}`, but not `$$NAME` or `$${NAME}`) and the names that it looks up without a `$`, see `parseListedNames`.
 * Known gap: Compose also fills in names listed without a value under `build.args`, and those are not found.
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
 * the container as text. A name inside the default of another, such as `B` in `${A:-${B}}`, is not included on
 * purpose: a deploy writes these names to `.env` even when empty, and an empty `B` would change `${A:-${B-x}}`.
 */
export function parseBracedNames(content: string): Set<string> {
  return new Set(Array.from(content.matchAll(BRACED_REGEX), ([, name]) => name));
}

/**
 * Names whose stored values a deploy looks up for the stack's `.env` file. These are the variables, and also names
 * used only as `$${NAME}`. Compose leaves `$${NAME}` for a shell in the container to replace, and with
 * `env_file: .env` that shell gets the value from this file.
 *
 * Keep this order: names in braces as they appear in the text, then the rest. The `.env` lines follow it, and a push
 * skips the deploy when the hash of `.env` equals the hash saved with the last deploy. After a change of the order, the
 * next push of a stack with several names would deploy it again although nothing changed.
 */
export function parseEnvNames(content: string): string[] {
  return Array.from(new Set([...parseBracedNames(content), ...parseVariables(content)]));
}
