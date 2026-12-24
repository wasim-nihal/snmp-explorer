/** MIB tree construction from flat MibObject lists. Pure logic. */
import { MibObject } from './types';
import { compareOid, normalizeOid, parentOid } from './oid';

export interface MibTreeNode {
  object: MibObject;
  children: MibTreeNode[];
  /** True when this node was synthesised to fill a missing ancestor. */
  synthetic: boolean;
}

function syntheticNode(oid: string): MibTreeNode {
  const arc = oid.split('.').pop() ?? oid;
  return {
    object: { name: arc, oid, kind: 'node', description: '(intermediate node)' },
    children: [],
    synthetic: true,
  };
}

/**
 * Build a forest from flat objects. Missing ancestors are synthesised so
 * every object is reachable; children are sorted by OID arc order.
 * Duplicate OIDs: the later object wins (loaded MIBs override built-ins).
 */
export function buildTree(objects: MibObject[]): MibTreeNode[] {
  const byOid = new Map<string, MibTreeNode>();
  for (const obj of objects) {
    const oid = normalizeOid(obj.oid);
    if (!oid) { continue; }
    const existing = byOid.get(oid);
    if (existing) {
      existing.object = { ...obj, oid };
      existing.synthetic = false;
    } else {
      byOid.set(oid, { object: { ...obj, oid }, children: [], synthetic: false });
    }
  }
  // Synthesise ancestors.
  for (const oid of [...byOid.keys()]) {
    let p = parentOid(oid);
    while (p && !byOid.has(p)) {
      byOid.set(p, syntheticNode(p));
      p = parentOid(p);
    }
  }
  const roots: MibTreeNode[] = [];
  for (const node of byOid.values()) {
    const p = parentOid(node.object.oid);
    const parent = p ? byOid.get(p) : undefined;
    if (parent && parent !== node) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortRec = (nodes: MibTreeNode[]): void => {
    nodes.sort((a, b) => compareOid(a.object.oid, b.object.oid));
    for (const n of nodes) { sortRec(n.children); }
  };
  sortRec(roots);
  // Collapse single-child synthetic chains at the root (e.g. iso.org.dod)
  // only when they carry no real object, to keep the tree shallow.
  let result = roots;
  while (result.length === 1 && result[0].synthetic && result[0].children.length === 1) {
    result = result[0].children;
  }
  return result;
}

/** Flatten a forest depth-first. */
export function flattenTree(roots: MibTreeNode[]): MibTreeNode[] {
  const out: MibTreeNode[] = [];
  const walk = (nodes: MibTreeNode[]): void => {
    for (const n of nodes) { out.push(n); walk(n.children); }
  };
  walk(roots);
  return out;
}

/**
 * Filter a forest to nodes matching `query` (name substring, OID prefix,
 * or description substring, case-insensitive) plus their ancestors.
 * Returns a new forest; original nodes are not mutated.
 */
export function filterTree(roots: MibTreeNode[], query: string): MibTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) { return roots; }
  const matches = (n: MibTreeNode): boolean =>
    n.object.name.toLowerCase().includes(q) ||
    n.object.oid.startsWith(q.replace(/^\./, '')) ||
    (n.object.description ?? '').toLowerCase().includes(q);
  const rec = (nodes: MibTreeNode[]): MibTreeNode[] => {
    const out: MibTreeNode[] = [];
    for (const n of nodes) {
      const kids = rec(n.children);
      if (matches(n) || kids.length > 0) {
        out.push({ object: n.object, synthetic: n.synthetic, children: matches(n) && kids.length === 0 ? n.children : kids });
      }
    }
    return out;
  };
  return rec(roots);
}

/** Find a node by OID in a forest (for reveal). */
export function findNode(roots: MibTreeNode[], oid: string): MibTreeNode | undefined {
  const target = normalizeOid(oid);
  for (const n of flattenTree(roots)) {
    if (n.object.oid === target) { return n; }
  }
  return undefined;
}
