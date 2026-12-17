// R1: which edit is current for one field.
// Compare (versionAt, sourcePriority, eventKey) element by element; the larger tuple wins.
//  - versionAt: webhook/feed -> occurredAt; portal save -> Postgres clock after the row lock (A5).
//  - sourcePriority: settles exact-millisecond ties. Portal wins ties (assumption A7).
//  - eventKey: last tie-break, so every replay / every worker picks the same winner.

export type Source = 'salesforce' | 'portal';

export const PRIORITY: Record<Source, number> = { salesforce: 1, portal: 2 };

export interface Version {
  at: number; // epoch milliseconds
  priority: number;
  eventKey: string;
}

export function compareVersion(a: Version, b: Version): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
  if (a.eventKey === b.eventKey) return 0;
  return a.eventKey < b.eventKey ? -1 : 1;
}

/** True when the incoming edit should become the current value. */
export function wins(incoming: Version, current: Version | null): boolean {
  return current === null || compareVersion(incoming, current) > 0;
}
