import * as vscode from 'vscode';
import { TrapRecord, Varbind } from './core/types';
import { config, state } from './state';
import { escapeHtml, newId, saveTextFile, webviewPage } from './webviewUtil';
import { showError } from './helperClient';

const MAX_TRAPS = 500;
let traps: TrapRecord[] = [];
let listening = false;
let statusBar: vscode.StatusBarItem | undefined;

export function isListening(): boolean { return listening; }
export function listTraps(): TrapRecord[] { return traps; }

export class TrapTreeItem extends vscode.TreeItem {
  constructor(public readonly trap: TrapRecord) {
    super(trap.trapName ?? trap.trapOid, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'trap';
    const when = new Date(trap.timestamp).toLocaleTimeString();
    this.description = `${trap.source} · ${when}`;
    this.tooltip = new vscode.MarkdownString(
      `**${trap.trapName ?? trap.trapOid}**\n\n- Source: ${trap.source}\n- Version: ${trap.version}\n- At: ${trap.timestamp}\n- Varbinds: ${trap.varbinds.length}`);
    this.iconPath = new vscode.ThemeIcon('bell');
    this.command = { command: 'snmpExplorer.showTrapDetails', title: 'Trap Details', arguments: [this] };
  }
}

class TrapsProvider implements vscode.TreeDataProvider<TrapTreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void { this.emitter.fire(); }
  getTreeItem(item: TrapTreeItem): vscode.TreeItem { return item; }
  getChildren(): TrapTreeItem[] { return traps.map((t) => new TrapTreeItem(t)); }
}

export const trapsProvider = new TrapsProvider();

function updateStatusBar(): void {
  if (!statusBar) {
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    statusBar.command = 'snmpExplorer.stopTraps';
  }
  if (listening) {
    statusBar.text = `$(bell) Traps :${config().get<number>('trapPort', 1162)}`;
    statusBar.tooltip = 'SNMP trap listener running — click to stop';
    statusBar.show();
  } else {
    statusBar.hide();
  }
}

/** Register the helper notification handler. Call once at activation. */
export function initTraps(context: vscode.ExtensionContext): void {
  context.subscriptions.push(state.helper.onNotification('trap.received', (params) => {
    const p = params as { source: string; version: string; trapOid: string; varbinds: Varbind[]; timestamp: string };
    const record: TrapRecord = {
      id: newId(),
      source: p.source,
      version: p.version,
      trapOid: p.trapOid,
      trapName: state.nameForOid(p.trapOid),
      varbinds: (p.varbinds ?? []).map((v) => ({ ...v, name: v.name ?? state.nameForOid(v.oid) })),
      timestamp: p.timestamp ?? new Date().toISOString(),
    };
    traps = [record, ...traps].slice(0, MAX_TRAPS);
    trapsProvider.refresh();
    state.output.appendLine(`[trap] ${record.trapName} from ${record.source} (${record.varbinds.length} varbinds)`);
    if (config().get<boolean>('trapNotify', true)) {
      void vscode.window.showInformationMessage(
        `SNMP trap ${record.trapName} from ${record.source}`, 'Show Traps')
        .then((choice) => {
          if (choice === 'Show Traps') {
            void vscode.commands.executeCommand('snmpExplorer.traps.focus');
          }
        });
    }
  }));
}

export async function startTraps(): Promise<void> {
  if (listening) {
    void vscode.window.showInformationMessage('Trap listener is already running.');
    return;
  }
  const portStr = await vscode.window.showInputBox({
    title: 'Trap listener port',
    prompt: 'Standard trap port is 162 (may need elevated privileges); 1162 is a common unprivileged alternative.',
    value: String(config().get<number>('trapPort', 1162)),
    validateInput: (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= 65535 ? undefined : 'Enter a port between 1 and 65535';
    },
    ignoreFocusOut: true,
  });
  if (portStr === undefined) { return; }
  const network = config().get<string>('trapNetwork', 'udp');
  try {
    await state.helper.call('trap.listen', { port: Number(portStr), network }, 15000);
    listening = true;
    updateStatusBar();
    void vscode.window.showInformationMessage(
      `Listening for SNMP traps on ${network}/${portStr}. Point agents' trap destinations here.`);
  } catch (err) {
    await showError('starting trap listener', err);
  }
}

export async function stopTraps(): Promise<void> {
  if (!listening) { return; }
  try {
    await state.helper.call('trap.stop', {}, 10000);
  } catch (err) {
    state.output.appendLine(`[trap] stop failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  listening = false;
  updateStatusBar();
  void vscode.window.showInformationMessage('Trap listener stopped.');
}

export function clearTraps(): void {
  traps = [];
  trapsProvider.refresh();
}

export function showTrapDetails(trap: TrapRecord): void {
  const panel = vscode.window.createWebviewPanel(
    'snmpTrap', `Trap ${trap.trapName ?? trap.trapOid}`, vscode.ViewColumn.Active, { enableScripts: true });
  const rows = trap.varbinds.map((vb) => `<tr>
      <td class="mono">${escapeHtml(vb.name ?? state.nameForOid(vb.oid))}<br><span class="muted">${escapeHtml(vb.oid)}</span></td>
      <td>${escapeHtml(vb.type)}</td><td>${escapeHtml(vb.value)}</td></tr>`).join('');
  panel.webview.html = webviewPage('Trap Details', `
    <h1>${escapeHtml(trap.trapName ?? trap.trapOid)}</h1>
    <p class="muted mono">${escapeHtml(trap.trapOid)}</p>
    <table>
      <tr><th style="width:140px">Source</th><td>${escapeHtml(trap.source)}</td></tr>
      <tr><th>Version</th><td>${escapeHtml(trap.version)}</td></tr>
      <tr><th>Received</th><td>${escapeHtml(trap.timestamp)}</td></tr>
    </table>
    <div class="toolbar"><button id="export">Export JSON</button></div>
    <h2>Varbinds</h2>
    ${trap.varbinds.length
      ? `<table><tr><th>Object</th><th>Type</th><th>Value</th></tr>${rows}</table>`
      : '<p>No varbinds.</p>'}`,
    `const vscode = acquireVsCodeApi();
     document.getElementById('export').addEventListener('click', () => vscode.postMessage({ type: 'export' }));`);
  panel.webview.onDidReceiveMessage(async (msg: { type: string }) => {
    if (msg.type === 'export') {
      await saveTextFile('snmp-trap.json', JSON.stringify(trap, null, 2), { JSON: ['json'] });
    }
  });
}
