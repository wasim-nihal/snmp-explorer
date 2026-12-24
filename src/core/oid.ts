/** OID arithmetic. Pure logic, no vscode import. */

export function normalizeOid(oid: string): string {
  return oid.trim().replace(/^\./, '').replace(/\.$/, '');
}

export function isNumericOid(s: string): boolean {
  return /^\.?\d+(\.\d+)*$/.test(s.trim());
}

export function parseOid(oid: string): number[] {
  const n = normalizeOid(oid);
  if (!n) { return []; }
  return n.split('.').map((p) => {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0) { throw new Error(`Invalid OID arc "${p}" in "${oid}"`); }
    return v;
  });
}

export function isValidOid(oid: string): boolean {
  if (!isNumericOid(oid)) { return false; }
  const arcs = parseOid(oid);
  if (arcs.length < 1) { return false; }
  if (arcs[0] > 2) { return false; }
  if (arcs.length > 1 && arcs[0] < 2 && arcs[1] > 39) { return false; }
  return arcs.every((a) => a <= 4294967295);
}

/** Numeric arc-by-arc comparison (so 1.3.9 < 1.3.10). */
export function compareOid(a: string, b: string): number {
  const pa = parseOid(a);
  const pb = parseOid(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) { return -1; }
    if (i >= pb.length) { return 1; }
    if (pa[i] !== pb[i]) { return pa[i] < pb[i] ? -1 : 1; }
  }
  return 0;
}

export function parentOid(oid: string): string {
  const arcs = parseOid(oid);
  return arcs.slice(0, -1).join('.');
}

export function lastArc(oid: string): number {
  const arcs = parseOid(oid);
  return arcs.length ? arcs[arcs.length - 1] : 0;
}

/** True if `oid` equals `prefix` or sits underneath it. */
export function isUnder(oid: string, prefix: string): boolean {
  const o = normalizeOid(oid);
  const p = normalizeOid(prefix);
  return o === p || o.startsWith(p + '.');
}

/** Suffix of `oid` below `prefix` ('' if equal, undefined if not under). */
export function oidSuffix(oid: string, prefix: string): string | undefined {
  const o = normalizeOid(oid);
  const p = normalizeOid(prefix);
  if (o === p) { return ''; }
  if (o.startsWith(p + '.')) { return o.slice(p.length + 1); }
  return undefined;
}

/**
 * Longest-prefix name resolution against a name index.
 * Returns e.g. "ifDescr.3" for 1.3.6.1.2.1.2.2.1.2.3, or the OID itself.
 */
export function resolveOidName(
  oid: string,
  byOid: ReadonlyMap<string, { name: string }>,
): string {
  let cur = normalizeOid(oid);
  const suffix: string[] = [];
  while (cur) {
    const hit = byOid.get(cur);
    if (hit) {
      return suffix.length ? `${hit.name}.${suffix.join('.')}` : hit.name;
    }
    const arcs = cur.split('.');
    suffix.unshift(arcs[arcs.length - 1]);
    cur = arcs.slice(0, -1).join('.');
  }
  return normalizeOid(oid);
}

/** Split "ifDescr.3" into { name: "ifDescr", suffix: "3" }. */
export function splitNameSuffix(query: string): { name: string; suffix: string } {
  const m = /^([A-Za-z][A-Za-z0-9_-]*)((?:\.\d+)*)$/.exec(query.trim());
  if (!m) { return { name: query.trim(), suffix: '' }; }
  return { name: m[1], suffix: m[2].replace(/^\./, '') };
}
