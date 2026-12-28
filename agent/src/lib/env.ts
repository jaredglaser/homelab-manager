export type EnvSource = Record<string, string | undefined>;

interface EnvReader<T> {
  default?: string;
  /** `fallback` is the entry's own default, or empty when it has none. */
  parse: (raw: string | undefined, fallback: string) => T;
}

export interface EnvFileEntry {
  section: string;
  /** At most two lines: more goes in self-hosting/README.md or docs/. */
  comment?: string;
  /** Value on the line in .env.example, when it is not the default. */
  example?: string;
  active?: boolean;
  unquoted?: boolean;
}

/** Set by a person, so it has a line in .env.example. */
export type Setting<T> = EnvReader<T> & EnvFileEntry & { setBy: 'operator' | 'developer' };

/** Set by a person on the agent container, so it has a row in self-hosting/README.md. */
export type AgentSetting<T> = EnvReader<T> & { setBy: 'operator'; section?: undefined; description: string; example?: string };

/** Set by the image build, the agent's updater or the operating system, or removed. It is not documented for users. */
export type InternalVariable<T> = EnvReader<T> & { setBy: 'image' | 'updater' | 'system' | 'nobody' };

export type EnvSpec = Setting<unknown> | AgentSetting<unknown> | InternalVariable<unknown>;
export type EnvValues<S extends Record<string, EnvSpec>> = { readonly [K in keyof S]: ReturnType<S[K]['parse']> };

export const optional = { parse: (raw: string | undefined) => raw };

/** An empty value counts as unset. */
export const text = (raw: string | undefined, fallback: string) => raw || fallback;

/** An empty value is kept, so it does not fall back to the default. */
export const textOrEmpty = (raw: string | undefined, fallback: string) => raw ?? fallback;

/** Each property parses its variable on every read, so an invalid value fails where it is used and not at import. */
export function readEnv<S extends Record<string, EnvSpec>>(specs: S, source: () => EnvSource = () => process.env): EnvValues<S> {
  const values = {};
  for (const [name, spec] of Object.entries(specs)) {
    Object.defineProperty(values, name, { enumerable: true, get: () => spec.parse(source()[name], spec.default ?? '') });
  }
  return values as EnvValues<S>;
}

/** The whole environment, to spread into that of a child process. */
export const wholeEnv = (): EnvSource => ({ ...process.env });

/** For names that are only known at runtime, such as MASTER_KEY_v2. */
export const envEntriesStartingWith = (prefix: string) => Object.entries(process.env).filter(([name]) => name.startsWith(prefix));
