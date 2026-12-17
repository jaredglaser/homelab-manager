// Each sample breaks the rule named above it. scripts/__tests__/strict-lint-rules.test.ts lints this file with eslint.config.mjs.

// no-deprecated
/** @deprecated Use current() instead. */
export function legacy(): number {
  return 1;
}
export const legacyValue = legacy();

// no-generated-empty-object-type
export type NothingLeft = Omit<{ a: string }, 'a'>;

// no-mixed-enums
export enum MixedEnum {
  A = 0,
  B = 'b',
}

// no-non-null-asserted-nullish-coalescing
export function withFallback(read: () => string | undefined): string {
  return read()! ?? 'fallback';
}

// no-unnecessary-template-expression
export function wrapped(value: string): string {
  return `${value}`;
}

// prefer-literal-enum-member
const ONE = 1;
export enum ComputedEnum {
  A = ONE,
}

// prefer-reduce-type-parameter
export function collect(values: number[]): number[] {
  return values.reduce((all, value) => all.concat(value), [] as number[]);
}

// prefer-return-this-type
export class Builder {
  named(): Builder {
    return this;
  }
}

// related-getter-setter-pairs
export class Mismatched {
  get value(): string {
    return '';
  }
  set value(_next: number) {}
}

// unified-signatures
export function overloaded(value: string): string;
export function overloaded(value: number): string;
export function overloaded(value: string | number): string {
  return String(value);
}

// adjacent-overload-signatures
export interface Split {
  first(): void;
  second(): void;
  first(value: string): void;
}

// ban-tslint-comment
// tslint:disable-next-line
export const afterTslint = 1;

// class-literal-property-style
export class LiteralGetter {
  get kind(): string {
    return 'fixed';
  }
}

// consistent-type-assertions
export const angleBracket = <string>(<unknown>'text');

// no-confusing-non-null-assertion
export function confusing(a: string | undefined, b: string): boolean {
  return a! == b;
}

// prefer-find
export function firstLarge(values: number[]): number | undefined {
  return values.filter((value) => value > 1)[0];
}

// prefer-function-type
export interface CallOnly {
  (value: string): void;
}

// no-unsafe-enum-assignment
export enum Color {
  Red = 0,
}
export function paint(color: Color): Color {
  return color;
}
const plainNumber: number = 0;
export const painted = paint(plainNumber);

// no-unnecessary-boolean-literal-compare
export function isOn(flag: boolean): boolean {
  return flag === true;
}

// no-unnecessary-type-parameters
export function takesOne<T>(value: T): string {
  return String(value);
}

// no-useless-default-assignment
export function optionalByDefault(value: string | undefined = undefined): string | undefined {
  return value;
}

// no-unsafe-class-instance-assignment
export class Point {
  x = 0;
}
export const fakePoint: Point = { x: 1 };

// no-extraneous-class
export class OnlyStatic {
  static value = 1;
}

// no-useless-constructor
export class EmptyConstructor {
  value = 1;
  constructor() {}
}

// no-misused-spread
export const letters = [...'text'];

// no-invalid-void-type
export type MaybeNothing = string | void;

// no-meaningless-void-operator
function nothing(): void {}
export function discard(): void {
  void nothing();
}

// consistent-generic-constructors
export const names: Set<string> = new Set();

// consistent-indexed-object-style
export interface Lookup {
  [key: string]: number;
}

// prefer-includes
export function hasB(value: string): boolean {
  return value.indexOf('b') !== -1;
}

// prefer-for-of
export function total(values: number[]): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i];
  return sum;
}

// prefer-string-starts-ends-with
export function startsWithA(value: string): boolean {
  return /^a/.test(value);
}

// prefer-regexp-exec
export function firstDigit(value: string): RegExpMatchArray | null {
  return value.match(/\d/);
}

// switch-exhaustiveness-check
export function side(value: 'left' | 'right'): string {
  switch (value) {
    case 'left':
      return 'L';
    default:
      return 'R';
  }
}
