const conjunction = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** `a, b and c` */
export function nameList(names: Iterable<string>): string {
  return conjunction.format(names);
}
