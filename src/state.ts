import * as vscode from 'vscode';
import { MibObject } from './core/types';
import { builtinObjects } from './core/builtinMib';
import { normalizeOid, resolveOidName, splitNameSuffix, isNumericOid } from './core/oid';
import type { HelperClient } from './helperClient';

export interface MibLoadError { file: string; message: string; }

/** Central, mutable extension state shared by providers and commands. */
export class AppState {
  helper!: HelperClient;
  context!: vscode.ExtensionContext;
  output!: vscode.OutputChannel;
  diagnostics!: vscode.DiagnosticCollection;

  /** Loaded (non-built-in) objects, keyed by OID. */
  private loaded = new Map<string, MibObject>();
  objects: MibObject[] = [];
  byOid = new Map<string, MibObject>();
  byName = new Map<string, MibObject>();
  unresolved: string[] = [];
  loadErrors: MibLoadError[] = [];
  loadedFiles: string[] = [];

  private readonly mibChangedEmitter = new vscode.EventEmitter<void>();
  readonly onMibChanged = this.mibChangedEmitter.event;

  constructor() {
    this.rebuildIndex();
  }

  private rebuildIndex(): void {
    const merged = new Map<string, MibObject>();
    for (const o of builtinObjects()) { merged.set(normalizeOid(o.oid), o); }
    for (const [oid, o] of this.loaded) { merged.set(oid, o); }
    this.objects = [...merged.values()];
    this.byOid = merged;
    this.byName = new Map();
    for (const o of this.objects) {
      // Prefer non-built-in definitions when names collide.
      const existing = this.byName.get(o.name);
      if (!existing || existing.module === 'built-in') { this.byName.set(o.name, o); }
    }
  }

  /** Replace all loaded objects (full reload). */
  setLoaded(objects: MibObject[], unresolved: string[], errors: MibLoadError[], files: string[]): void {
    this.loaded = new Map(objects.map((o) => [normalizeOid(o.oid), o]));
    this.unresolved = unresolved;
    this.loadErrors = errors;
    this.loadedFiles = files;
    this.rebuildIndex();
    this.mibChangedEmitter.fire();
  }

  /** Merge additional objects into the loaded set. */
  addLoaded(objects: MibObject[], unresolved: string[], errors: MibLoadError[], files: string[]): void {
    for (const o of objects) { this.loaded.set(normalizeOid(o.oid), o); }
    this.unresolved = [...new Set([...this.unresolved, ...unresolved])];
    this.loadErrors = [...this.loadErrors, ...errors];
    this.loadedFiles = [...new Set([...this.loadedFiles, ...files])];
    this.rebuildIndex();
    this.mibChangedEmitter.fire();
  }

  /** Resolve an OID to "name.suffix" using the local index. */
  nameForOid(oid: string): string {
    return resolveOidName(oid, this.byOid);
  }

  objectForOid(oid: string): MibObject | undefined {
    let cur = normalizeOid(oid);
    while (cur) {
      const hit = this.byOid.get(cur);
      if (hit) { return hit; }
      const i = cur.lastIndexOf('.');
      if (i < 0) { break; }
      cur = cur.slice(0, i);
    }
    return undefined;
  }

  /**
   * Resolve user input (numeric OID, object name, or name.suffix) to a
   * numeric OID locally; returns undefined when unknown (caller may ask
   * the helper's mib.resolve).
   */
  resolveLocal(query: string): { oid: string; name: string } | undefined {
    const q = query.trim();
    if (isNumericOid(q)) {
      const oid = normalizeOid(q);
      return { oid, name: this.nameForOid(oid) };
    }
    const { name, suffix } = splitNameSuffix(q);
    const obj = this.byName.get(name);
    if (!obj) { return undefined; }
    const oid = suffix ? `${normalizeOid(obj.oid)}.${suffix}` : normalizeOid(obj.oid);
    return { oid, name: suffix ? `${name}.${suffix}` : name };
  }

  /** Instance OID for a scalar (append .0 unless already an instance). */
  instanceOid(obj: MibObject): string {
    const oid = normalizeOid(obj.oid);
    return obj.kind === 'scalar' ? `${oid}.0` : oid;
  }
}

export const state = new AppState();

export function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('snmpExplorer');
}
