import * as vscode from 'vscode';
import { HistoryEntry } from './core/types';
import { diffSnapshots } from './core/diff';
import { escapeHtml, newId, saveTextFile, webviewPage } from './webviewUtil';
import { state } from './state';

const HISTORY_KEY = 'snmpExplorer.history';
const MAX_ENTRIES = 100;
const MAX_VARBINDS_PER_ENTRY = 5000;

let ctx: vscode.ExtensionContext;
export function initHistory(context: vscode.ExtensionContext): void { ctx = context; }

export function listHistory(): HistoryEntry[] {
  return ctx.globalState.get<HistoryEntry[]>(HISTORY_KEY, []);
}

export async function recordHistory(entry: Omit<HistoryEntry, 'id' | 'timestamp'>): Promise<HistoryEntry> {
  const full: HistoryEntry = {
    ...entry,
    id: newId(),
    timestamp: new Date().toISOString(),
    varbinds: entry.varbinds.slice(0, MAX_VARBINDS_PER_ENTRY),
  };
  const entries = [full, ...listHistory()].slice(0, MAX_ENTRIES);
  await ctx.globalState.update(HISTORY_KEY, entries);
  historyProvider.refresh();
  return full;
}

export async function clearHistory(): Promise<void> {
  await ctx.globalState.update(HISTORY_KEY, []);
  historyProvider.refresh();
}

export class HistoryTreeItem extends vscode.TreeItem {
  constructor(public readonly entry: HistoryEntry) {
    super(`${entry.op.toUpperCase()} ${entry.oidName ?? entry.oid}`, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'historyEntry';
    const when = new Date(entry.timestamp).toLocaleTimeString();
    this.description = `${entry.agentName} · ${when} · ${entry.error ? 'error' : `${entry.varbinds.length} varbinds`}`;
    this.tooltip = new vscode.MarkdownString(
      `**${entry.op.toUpperCase()}** \`${entry.oid}\`\n\n- Agent: ${entry.agentName} (${entry.host})\n- At: ${entry.timestamp}` +
      (entry.error ? `\n- Error: ${entry.error}` : `\n- Varbinds: ${entry.varbinds.length}${entry.truncated ? ' (truncated)' : ''}`));
    this.iconPath = new vscode.ThemeIcon(entry.error ? 'error' : 'history');
    this.command = { command: 'snmpExplorer.showHistoryEntry', title: 'Show Result', arguments: [this] };
  }
}

class HistoryProvider implements vscode.TreeDataProvider<HistoryTreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void { this.emitter.fire(); }
  getTreeItem(item: HistoryTreeItem): vscode.TreeItem { return item; }
  getChildren(): HistoryTreeItem[] { return listHistory().map((e) => new HistoryTreeItem(e)); }
}

export const historyProvider = new HistoryProvider();

/** Pick two snapshots and show an added/removed/changed diff webview. */
export async function diffHistory(): Promise<void> {
  const entries = listHistory().filter((e) => !e.error);
  if (entries.length < 2) {
    void vscode.window.showInformationMessage('Run at least two requests first, then diff their snapshots.');
    return;
  }
  const toPick = (e: HistoryEntry) => ({
    label: `${e.op.toUpperCase()} ${e.oidName ?? e.oid}`,
    description: `${e.agentName} · ${new Date(e.timestamp).toLocaleString()} · ${e.varbinds.length} varbinds`,
    entry: e,
  });
  const beforePick = await vscode.window.showQuickPick(entries.map(toPick),
    { title: 'Diff: choose the OLDER (before) snapshot', ignoreFocusOut: true });
  if (!beforePick) { return; }
  const afterPick = await vscode.window.showQuickPick(
    entries.filter((e) => e.id !== beforePick.entry.id).map(toPick),
    { title: 'Diff: choose the NEWER (after) snapshot', ignoreFocusOut: true });
  if (!afterPick) { return; }
  showDiff(beforePick.entry, afterPick.entry);
}

export function showDiff(before: HistoryEntry, after: HistoryEntry): void {
  const diff = diffSnapshots(before.varbinds, after.varbinds);
  const panel = vscode.window.createWebviewPanel(
    'snmpDiff', 'SNMP Snapshot Diff', vscode.ViewColumn.Active, { enableScripts: true });
  const interesting = diff.entries.filter((e) => e.kind !== 'unchanged');
  const rows = interesting.map((e) => {
    const name = e.name ?? state.nameForOid(e.oid);
    return `<tr>
      <td class="${e.kind}">${e.kind}</td>
      <td class="mono">${escapeHtml(name)}<br><span class="muted">${escapeHtml(e.oid)}</span></td>
      <td>${e.before ? escapeHtml(e.before.value) : '<span class="muted">—</span>'}</td>
      <td>${e.after ? escapeHtml(e.after.value) : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('');
  panel.webview.html = webviewPage('Snapshot Diff', `
    <h1>Snapshot diff</h1>
    <p class="muted">Before: ${escapeHtml(before.op.toUpperCase())} ${escapeHtml(before.oidName ?? before.oid)}
      on ${escapeHtml(before.agentName)} at ${escapeHtml(before.timestamp)}<br>
      After: ${escapeHtml(after.op.toUpperCase())} ${escapeHtml(after.oidName ?? after.oid)}
      on ${escapeHtml(after.agentName)} at ${escapeHtml(after.timestamp)}</p>
    <p><span class="added">${diff.added} added</span> · <span class="removed">${diff.removed} removed</span> ·
       <span class="changed">${diff.changed} changed</span> · ${diff.unchanged} unchanged</p>
    <div class="toolbar"><button id="export">Export diff as JSON</button></div>
    ${interesting.length
      ? `<table><tr><th>Change</th><th>Object</th><th>Before</th><th>After</th></tr>${rows}</table>`
      : '<p>No differences between these snapshots.</p>'}`,
    `const vscode = acquireVsCodeApi();
     document.getElementById('export').addEventListener('click', () => vscode.postMessage({ type: 'export' }));`);
  panel.webview.onDidReceiveMessage(async (msg: { type: string }) => {
    if (msg.type === 'export') {
      await saveTextFile('snmp-diff.json', JSON.stringify({
        before: { op: before.op, oid: before.oid, agent: before.agentName, timestamp: before.timestamp },
        after: { op: after.op, oid: after.oid, agent: after.agentName, timestamp: after.timestamp },
        summary: { added: diff.added, removed: diff.removed, changed: diff.changed, unchanged: diff.unchanged },
        changes: interesting.map((e) => ({
          oid: e.oid, name: e.name ?? state.nameForOid(e.oid), kind: e.kind,
          before: e.before?.value, after: e.after?.value,
        })),
      }, null, 2), { JSON: ['json'] });
    }
  });
}
