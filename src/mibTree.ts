import * as vscode from 'vscode';
import * as path from 'path';
import { MibObject } from './core/types';
import { buildTree, filterTree, findNode, MibTreeNode } from './core/tree';
import { config, state } from './state';
import { escapeHtml, webviewPage } from './webviewUtil';
import { showError } from './helperClient';

const KIND_ICONS: Record<string, string> = {
  scalar: 'symbol-variable',
  table: 'table',
  entry: 'list-tree',
  column: 'symbol-field',
  notification: 'bell',
  node: 'folder',
  group: 'symbol-namespace',
  compliance: 'checklist',
  identity: 'symbol-object',
};

export class MibTreeItem extends vscode.TreeItem {
  constructor(public readonly node: MibTreeNode) {
    const obj = node.object;
    super(obj.name, node.children.length
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    this.id = obj.oid;
    this.description = obj.oid;
    this.contextValue =
      obj.kind === 'table' || obj.kind === 'entry' ? 'mibTable'
      : obj.kind === 'scalar' || obj.kind === 'column' ? 'mibScalar'
      : 'mibObject';
    this.iconPath = new vscode.ThemeIcon(KIND_ICONS[obj.kind] ?? 'symbol-misc');
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${obj.name}** \`${obj.oid}\`\n\n`);
    if (obj.syntax) { md.appendMarkdown(`- Syntax: \`${obj.syntax}\`\n`); }
    if (obj.access) { md.appendMarkdown(`- Access: ${obj.access}\n`); }
    if (obj.module) { md.appendMarkdown(`- Module: ${obj.module}\n`); }
    if (obj.description) { md.appendMarkdown(`\n${obj.description}\n`); }
    this.tooltip = md;
    this.command = {
      command: 'snmpExplorer.showObjectDetails',
      title: 'Show Object Details',
      arguments: [this],
    };
  }
}

export class MibTreeProvider implements vscode.TreeDataProvider<MibTreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: MibTreeNode[] = [];
  private filter = '';
  /** Item cache so treeView.reveal() receives identical objects. */
  private itemCache = new Map<string, MibTreeItem>();

  constructor() {
    this.rebuild();
    state.onMibChanged(() => this.rebuild());
  }

  private rebuild(): void {
    this.roots = buildTree(state.objects);
    this.itemCache.clear();
    this.emitter.fire();
  }

  refresh(): void { this.rebuild(); }

  setFilter(filter: string): void {
    this.filter = filter;
    this.itemCache.clear();
    this.emitter.fire();
  }

  getFilter(): string { return this.filter; }

  private visibleRoots(): MibTreeNode[] {
    return this.filter ? filterTree(this.roots, this.filter) : this.roots;
  }

  private itemFor(node: MibTreeNode): MibTreeItem {
    let item = this.itemCache.get(node.object.oid);
    if (!item || item.node !== node) {
      item = new MibTreeItem(node);
      this.itemCache.set(node.object.oid, item);
    }
    return item;
  }

  getTreeItem(item: MibTreeItem): vscode.TreeItem { return item; }

  getChildren(item?: MibTreeItem): MibTreeItem[] {
    const nodes = item ? item.node.children : this.visibleRoots();
    return nodes.map((n) => this.itemFor(n));
  }

  getParent(item: MibTreeItem): MibTreeItem | undefined {
    const oid = item.node.object.oid;
    const parentOid = oid.split('.').slice(0, -1).join('.');
    const parent = findNode(this.visibleRoots(), parentOid) ?? findNode(this.roots, parentOid);
    return parent ? this.itemFor(parent) : undefined;
  }

  itemForOid(oid: string): MibTreeItem | undefined {
    const node = findNode(this.roots, oid);
    return node ? this.itemFor(node) : undefined;
  }
}

export const mibTreeProvider = new MibTreeProvider();

// ---------------------------------------------------------------- MIB loading

interface MibLoadResult {
  modules: Array<{ name: string; objects: MibObject[] }>;
  unresolved: string[];
  errors: Array<{ file: string; message: string }>;
}

async function readFiles(uris: vscode.Uri[]): Promise<Array<{ name: string; content: string }>> {
  const files: Array<{ name: string; content: string }> = [];
  for (const uri of uris) {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      files.push({ name: path.basename(uri.fsPath), content: Buffer.from(bytes).toString('utf8') });
    } catch (e) {
      state.output.appendLine(`[mib] could not read ${uri.fsPath}: ${String(e)}`);
    }
  }
  return files;
}

function publishDiagnostics(uris: vscode.Uri[], result: MibLoadResult): void {
  // Map errors to files by basename; unresolved symbols become warnings on
  // the first line that mentions them (best effort, per loaded file).
  for (const uri of uris) {
    const base = path.basename(uri.fsPath);
    const diags: vscode.Diagnostic[] = [];
    for (const err of result.errors.filter((e) => e.file === base)) {
      const d = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1), err.message, vscode.DiagnosticSeverity.Error);
      d.source = 'SNMP Explorer';
      diags.push(d);
    }
    if (diags.length) { state.diagnostics.set(uri, diags); }
    else { state.diagnostics.delete(uri); }
  }
}

/** Load MIB files through the helper and merge into the tree. */
export async function loadMibFiles(uris: vscode.Uri[], opts: { replace?: boolean; quiet?: boolean } = {}): Promise<boolean> {
  if (!uris.length) { return false; }
  const files = await readFiles(uris);
  if (!files.length) { return false; }
  try {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Loading ${files.length} MIB file(s)…` },
      () => state.helper.call<MibLoadResult>('mib.load', { files }, 120000),
    );
    const objects: MibObject[] = [];
    for (const mod of result.modules ?? []) {
      for (const o of mod.objects ?? []) { objects.push({ ...o, module: o.module ?? mod.name }); }
    }
    const names = files.map((f) => f.name);
    if (opts.replace) {
      state.setLoaded(objects, result.unresolved ?? [], result.errors ?? [], names);
    } else {
      state.addLoaded(objects, result.unresolved ?? [], result.errors ?? [], names);
    }
    publishDiagnostics(uris, result);
    state.output.appendLine(
      `[mib] loaded ${objects.length} objects from ${names.join(', ')}` +
      (result.unresolved?.length ? `; unresolved: ${result.unresolved.join(', ')}` : '') +
      (result.errors?.length ? `; errors: ${result.errors.map((e) => `${e.file}: ${e.message}`).join('; ')}` : ''));
    if (!opts.quiet) {
      const problems = (result.errors?.length ?? 0) + (result.unresolved?.length ?? 0);
      const msg = `Loaded ${objects.length} MIB objects from ${files.length} file(s)` +
        (problems ? ` (${result.errors?.length ?? 0} errors, ${result.unresolved?.length ?? 0} unresolved symbols — see Problems/output)` : '');
      void vscode.window.showInformationMessage(msg);
    }
    return true;
  } catch (err) {
    if (!opts.quiet) { await showError('loading MIBs', err); }
    else { state.output.appendLine(`[mib] load failed: ${err instanceof Error ? err.message : String(err)}`); }
    return false;
  }
}

export async function loadWorkspaceMibs(opts: { quiet?: boolean } = {}): Promise<boolean> {
  const uris = await vscode.workspace.findFiles('**/*.{mib,my}', '**/node_modules/**', 500);
  if (!uris.length) {
    if (!opts.quiet) { void vscode.window.showInformationMessage('No .mib files found in the workspace.'); }
    return false;
  }
  return loadMibFiles(uris, { replace: true, quiet: opts.quiet });
}

export async function autoLoadWorkspaceMibs(): Promise<void> {
  if (config().get<boolean>('autoLoadWorkspaceMibs', true)) {
    await loadWorkspaceMibs({ quiet: true });
  }
}

// ------------------------------------------------------------------- details

let detailsPanel: vscode.WebviewPanel | undefined;

export function showObjectDetails(obj: MibObject): void {
  if (!detailsPanel) {
    detailsPanel = vscode.window.createWebviewPanel(
      'snmpObjectDetails', 'MIB Object', vscode.ViewColumn.Beside, { enableScripts: true });
    detailsPanel.onDidDispose(() => { detailsPanel = undefined; });
    detailsPanel.webview.onDidReceiveMessage(async (msg: { type: string; oid?: string }) => {
      if (!msg.oid) { return; }
      if (msg.type === 'get') { await vscode.commands.executeCommand('snmpExplorer.get', msg.oid); }
      if (msg.type === 'walk') { await vscode.commands.executeCommand('snmpExplorer.walk', msg.oid); }
      if (msg.type === 'set') { await vscode.commands.executeCommand('snmpExplorer.set', msg.oid); }
      if (msg.type === 'watch') { await vscode.commands.executeCommand('snmpExplorer.addToWatch', msg.oid); }
      if (msg.type === 'table') { await vscode.commands.executeCommand('snmpExplorer.tableView', msg.oid); }
    });
  }
  detailsPanel.title = `${obj.name} — MIB Object`;
  const rows: Array<[string, string]> = [
    ['Name', obj.name],
    ['OID', obj.oid],
    ['Kind', obj.kind],
  ];
  if (obj.module) { rows.push(['Module', obj.module]); }
  if (obj.syntax) { rows.push(['Syntax', obj.syntax]); }
  if (obj.access) { rows.push(['Access', obj.access]); }
  if (obj.status) { rows.push(['Status', obj.status]); }
  if (obj.index?.length) { rows.push(['Index', obj.index.join(', ')]); }
  const enums = obj.enums?.length
    ? `<h2>Enumerations</h2><table><tr><th>Name</th><th>Value</th></tr>${
        obj.enums.map((e) => `<tr><td>${escapeHtml(e.name)}</td><td>${e.value}</td></tr>`).join('')}</table>`
    : '';
  const isTable = obj.kind === 'table' || obj.kind === 'entry';
  detailsPanel.webview.html = webviewPage(obj.name, `
    <h1>${escapeHtml(obj.name)}</h1>
    <table>${rows.map(([k, v]) => `<tr><th style="width:120px">${escapeHtml(k)}</th><td class="mono">${escapeHtml(v)}</td></tr>`).join('')}</table>
    ${obj.description ? `<h2>Description</h2><p>${escapeHtml(obj.description)}</p>` : ''}
    ${enums}
    <div class="toolbar">
      <button data-action="get">GET</button>
      <button data-action="walk" class="secondary">WALK</button>
      ${isTable ? '<button data-action="table" class="secondary">Table View</button>' : ''}
      <button data-action="set" class="secondary">SET…</button>
      <button data-action="watch" class="secondary">Watch</button>
    </div>`,
    `const vscode = acquireVsCodeApi();
     document.querySelectorAll('button[data-action]').forEach(b =>
       b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.action, oid: ${JSON.stringify(obj.oid)} })));`);
  detailsPanel.reveal(vscode.ViewColumn.Beside, true);
}
