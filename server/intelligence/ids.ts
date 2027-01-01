let counter = 0;

/** Compact, collision-resistant id for intelligence entities. */
export function newId(prefix: string): string {
  counter = (counter + 1) % 0xffffff;
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36)}`;
}
