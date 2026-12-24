/** Reconstruct SNMP table rows/columns from a flat walk. Pure logic. */
import { Varbind } from './types';
import { compareOid, normalizeOid, oidSuffix } from './oid';

export interface TableColumn { oid: string; name: string; }
export interface TableRow { index: string; cells: Map<string, Varbind>; }
export interface ReconstructedTable {
  columns: TableColumn[];
  rows: TableRow[];
  /** Varbinds that did not belong to any column. */
  leftover: Varbind[];
}

/**
 * Group varbinds into rows. A varbind belongs to a column when its OID is
 * `<columnOid>.<index...>`; the index suffix identifies the row. This
 * handles multi-arc indexes (IP addresses, strings) correctly because the
 * whole suffix is the row key.
 */
export function reconstructTable(varbinds: Varbind[], columns: TableColumn[]): ReconstructedTable {
  const cols = [...columns].sort((a, b) => compareOid(a.oid, b.oid));
  const rowMap = new Map<string, TableRow>();
  const leftover: Varbind[] = [];
  // Longest column OID first so nested columns win over their parents.
  const byLen = [...cols].sort((a, b) => b.oid.length - a.oid.length);
  for (const vb of varbinds) {
    let placed = false;
    for (const col of byLen) {
      const suffix = oidSuffix(vb.oid, col.oid);
      if (suffix !== undefined && suffix !== '') {
        let row = rowMap.get(suffix);
        if (!row) { row = { index: suffix, cells: new Map() }; rowMap.set(suffix, row); }
        row.cells.set(normalizeOid(col.oid), vb);
        placed = true;
        break;
      }
    }
    if (!placed) { leftover.push(vb); }
  }
  const rows = [...rowMap.values()].sort((a, b) => compareOid(a.index, b.index));
  // Drop columns with no data at all (keeps grids readable after partial walks).
  const usedCols = cols.filter((c) => rows.some((r) => r.cells.has(normalizeOid(c.oid))));
  return { columns: usedCols.length ? usedCols : cols, rows, leftover };
}

/**
 * Infer columns from a walk rooted at a table/entry OID when no MIB column
 * definitions are available: the column OID is the entry OID plus one arc.
 */
export function inferColumns(varbinds: Varbind[], rootOid: string): TableColumn[] {
  const root = normalizeOid(rootOid);
  const seen = new Map<string, TableColumn>();
  for (const vb of varbinds) {
    const suffix = oidSuffix(vb.oid, root);
    if (suffix === undefined || suffix === '') { continue; }
    const arcs = suffix.split('.');
    if (arcs.length < 2) { continue; } // scalar instance, not a table cell
    const colOid = `${root}.${arcs[0]}`;
    if (!seen.has(colOid)) {
      const name = vb.name ? vb.name.replace(/\.\d+(\.\d+)*$/, '') : arcs[0];
      seen.set(colOid, { oid: colOid, name });
    }
  }
  return [...seen.values()].sort((a, b) => compareOid(a.oid, b.oid));
}

/** Render a reconstructed table as CSV (RFC 4180 quoting). */
export function tableToCsv(table: ReconstructedTable): string {
  const esc = (s: string): string => /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  const lines: string[] = [];
  lines.push(['index', ...table.columns.map((c) => c.name)].map(esc).join(','));
  for (const row of table.rows) {
    lines.push([row.index, ...table.columns.map((c) => row.cells.get(normalizeOid(c.oid))?.value ?? '')].map(esc).join(','));
  }
  return lines.join('\n') + '\n';
}
