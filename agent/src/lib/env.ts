export type EnvSource = Record<string, string | undefined>;

interface EnvReader<T> {
  default?: string;
  parse: (raw: string | undefined) => T;
}

export interface EnvFileEntry {
  section: string;
  /** `{default}` is replaced with the default the code uses. */
  comment?: string;
  /** Value on the line in .env.example, when it is not the default. */
  example?: string;
  active?: boolean;
  unquoted?: boolean;
}

/** Set by a person, so it has a line in .env.example. */
export type Setting<T> = EnvReader<T> & EnvFileEntry & { setBy: 'operator' | 'developer' };

/** Set by the image build, the agent's updater or the operating system, or removed. It has no line in .env.example. */
export type InternalVariable<T> = EnvReader<T> & { setBy: 'image' | 'updater' | 'system' | 'nobody' };

export type EnvSpec = Setting<unknown> | InternalVariable<unknown>;
export type EnvValues<S extends Record<string, EnvSpec>> = { readonly [K in keyof S]: ReturnType<S[K]['parse']> };

export const optional = { parse: (raw: string | undefined) => raw };

/** An empty value counts as unset. */
export const text = (fallback: string) => ({ default: fallback, parse: (raw: string | undefined) => raw || fallback });

/** An empty value is kept, so it does not fall back to the default. */
export const textOrEmpty = (fallback: string) => ({ default: fallback, parse: (raw: string | undefined) => raw ?? fallback });

/** Each property parses its variable on every read, so an invalid value fails where it is used and not at import. */
export function readEnv<S extends Record<string, EnvSpec>>(specs: S, source: () => EnvSource = () => process.env): EnvValues<S> {
  const values = {};
  for (const [name, spec] of Object.entries(specs)) {
    Object.defineProperty(values, name, { enumerable: true, get: () => spec.parse(source()[name]) });
  }
  return values as EnvValues<S>;
}

/** The whole environment, for a child process or a scan by name pattern. */
export const wholeEnv = (): EnvSource => ({ ...process.env });
