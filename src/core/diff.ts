/** Snapshot diff of two walks. Pure logic. */
import { Varbind } from './types';
import { compareOid, normalizeOid } from './oid';

export interface DiffEntry {
  oid: string;
  name?: string;
  kind: 'added' | 'removed' | 'changed' | 'unchanged';
  before?: Varbind;
  after?: Varbind;
}

export interface SnapshotDiff {
  entries: DiffEntry[];
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
}

export function diffSnapshots(before: Varbind[], after: Varbind[]): SnapshotDiff {
  const bMap = new Map(before.map((v) => [normalizeOid(v.oid), v]));
  const aMap = new Map(after.map((v) => [normalizeOid(v.oid), v]));
  const oids = [...new Set([...bMap.keys(), ...aMap.keys()])].sort(compareOid);
  const entries: DiffEntry[] = [];
  let added = 0, removed = 0, changed = 0, unchanged = 0;
  for (const oid of oids) {
    const b = bMap.get(oid);
    const a = aMap.get(oid);
    if (b && !a) { entries.push({ oid, name: b.name, kind: 'removed', before: b }); removed++; }
    else if (!b && a) { entries.push({ oid, name: a.name, kind: 'added', after: a }); added++; }
    else if (b && a) {
      if (b.value !== a.value || b.type !== a.type) {
        entries.push({ oid, name: a.name ?? b.name, kind: 'changed', before: b, after: a }); changed++;
      } else {
        entries.push({ oid, name: a.name ?? b.name, kind: 'unchanged', before: b, after: a }); unchanged++;
      }
    }
  }
  return { entries, added, removed, changed, unchanged };
}
