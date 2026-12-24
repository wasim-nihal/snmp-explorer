import * as vscode from 'vscode';
import { state } from './state';
import { HelperClient, showError } from './helperClient';
import {
  AgentTreeItem, addOrEditAgent, agentsProvider, deleteAgent, getAgent,
  initAgents, setActiveAgent, testAgent,
} from './agents';
import {
  MibTreeItem, autoLoadWorkspaceMibs, loadMibFiles, loadWorkspaceMibs,
  mibTreeProvider, showObjectDetails,
} from './mibTree';
import { runRequest, runSet, runWalk, showResults } from './operations';
import { clearTraps, initTraps, showTrapDetails, startTraps, stopTraps, TrapTreeItem, trapsProvider } from './traps';
import { addToWatch, disposeWatch, initWatch, openWatchPanel } from './watch';
import { showTableView } from './tableView';
import { openSimulatorPanel, startSimulator, stopSimulator } from './simulator';
import {
  HistoryTreeItem, clearHistory, diffHistory, historyProvider, initHistory,
} from './history';
import { registerLanguageFeatures } from './language';
import { generateGoCode } from './codegen';
import { snmpGetCli, snmpWalkCli } from './core/cli';
import { AgentProfile } from './core/types';

type OidArg = string | MibTreeItem | undefined;

/**
 * Turn a command argument (tree item / OID string / nothing) into the OID
 * to operate on. Scalars get their .0 instance for GET/SET/WATCH; table
 * columns prompt for an index suffix.
 */
async function oidFromArg(arg: OidArg, needsInstance: boolean): Promise<string | undefined> {
  if (typeof arg === 'string') { return arg; }
  if (!arg) { return undefined; }
  const obj = arg.node.object;
  if (!needsInstance) { return obj.oid; }
  if (obj.kind === 'scalar') { return `${obj.oid}.0`; }
  if (obj.kind === 'column') {
    const index = await vscode.window.showInputBox({
      title: `${obj.name} index`,
      prompt: 'Row index suffix, e.g. 1 (or 192.168.1.1 for IP-indexed tables)',
      validateInput: (v) => /^\d+(\.\d+)*$/.test(v.trim()) ? undefined : 'Enter a numeric index suffix',
      ignoreFocusOut: true,
    });
    if (index === undefined) { return undefined; }
    return `${obj.oid}.${index.trim()}`;
  }
  return obj.oid;
}

export function activate(context: vscode.ExtensionContext): void {
  state.context = context;
  state.output = vscode.window.createOutputChannel('SNMP Explorer');
  state.diagnostics = vscode.languages.createDiagnosticCollection('snmp-explorer');
  state.helper = new HelperClient(context.extensionPath);
  context.subscriptions.push(state.output, state.diagnostics, { dispose: () => state.helper.dispose() });

  initAgents(context);
  initHistory(context);
  initWatch(context);
  initTraps(context);
  registerLanguageFeatures(context);
  context.subscriptions.push({ dispose: disposeWatch });

  const mibView = vscode.window.createTreeView('snmpExplorer.mibBrowser', {
    treeDataProvider: mibTreeProvider, showCollapseAll: true,
  });
  context.subscriptions.push(
    mibView,
    vscode.window.registerTreeDataProvider('snmpExplorer.agents', agentsProvider),
    vscode.window.registerTreeDataProvider('snmpExplorer.traps', trapsProvider),
    vscode.window.registerTreeDataProvider('snmpExplorer.history', historyProvider),
  );

  const reg = (id: string, fn: (...args: never[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  };

  // ------------------------------------------------------------- MIB browser
  reg('snmpExplorer.refreshMib', async () => {
    mibTreeProvider.refresh();
    await loadWorkspaceMibs({ quiet: true });
  });
  reg('snmpExplorer.loadMibFile', async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      filters: { 'MIB files': ['mib', 'my', 'txt'] },
      title: 'Load MIB file(s)',
    });
    if (picked?.length) { await loadMibFiles(picked); }
  });
  reg('snmpExplorer.loadMibFolder', async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      title: 'Load all MIBs in folder',
    });
    if (!picked?.length) { return; }
    const pattern = new vscode.RelativePattern(picked[0], '**/*.{mib,my}');
    const uris = await vscode.workspace.findFiles(pattern, '**/node_modules/**', 500);
    if (!uris.length) {
      void vscode.window.showInformationMessage('No .mib files found in that folder.');
      return;
    }
    await loadMibFiles(uris);
  });
  reg('snmpExplorer.loadWorkspaceMibs', async () => { await loadWorkspaceMibs(); });
  reg('snmpExplorer.searchMib', async () => {
    const items = state.objects.map((o) => ({
      label: o.name,
      description: o.oid,
      detail: [o.kind, o.syntax, o.module].filter(Boolean).join(' · '),
      object: o,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Search MIB objects', matchOnDescription: true, matchOnDetail: true,
      placeHolder: 'Type an object name or OID…', ignoreFocusOut: true,
    });
    if (!picked) { return; }
    const item = mibTreeProvider.itemForOid(picked.object.oid);
    if (item) {
      try { await mibView.reveal(item, { select: true, focus: true, expand: true }); } catch { /* filtered out */ }
    }
    showObjectDetails(picked.object);
  });
  reg('snmpExplorer.filterMib', async () => {
    const filter = await vscode.window.showInputBox({
      title: 'Filter MIB tree',
      prompt: 'Show only objects matching this name, OID prefix or description (empty clears)',
      value: mibTreeProvider.getFilter(),
      ignoreFocusOut: true,
    });
    if (filter !== undefined) { mibTreeProvider.setFilter(filter.trim()); }
  });
  reg('snmpExplorer.clearMibFilter', () => mibTreeProvider.setFilter(''));
  reg('snmpExplorer.showObjectDetails', (arg: OidArg) => {
    if (arg instanceof MibTreeItem) { showObjectDetails(arg.node.object); }
    else if (typeof arg === 'string') {
      const obj = state.objectForOid(arg);
      if (obj) { showObjectDetails(obj); }
    }
  });
  reg('snmpExplorer.copyOid', async (arg: OidArg) => {
    const oid = typeof arg === 'string' ? arg : arg?.node.object.oid;
    if (oid) {
      await vscode.env.clipboard.writeText(oid);
      void vscode.window.showInformationMessage(`Copied OID ${oid}`);
    }
  });
  reg('snmpExplorer.copyName', async (arg: OidArg) => {
    const name = typeof arg === 'string' ? state.nameForOid(arg) : arg?.node.object.name;
    if (name) {
      await vscode.env.clipboard.writeText(name);
      void vscode.window.showInformationMessage(`Copied name ${name}`);
    }
  });

  // ------------------------------------------------------------------ agents
  reg('snmpExplorer.addAgent', async () => { await addOrEditAgent(); });
  reg('snmpExplorer.editAgent', async (item?: AgentTreeItem) => {
    const agent = item?.agent;
    if (agent) { await addOrEditAgent(agent); }
  });
  reg('snmpExplorer.deleteAgent', async (item?: AgentTreeItem) => {
    if (item?.agent) { await deleteAgent(item.agent); }
  });
  reg('snmpExplorer.selectAgent', async (item?: AgentTreeItem) => {
    if (item?.agent) {
      await setActiveAgent(item.agent.id);
      void vscode.window.showInformationMessage(`Active SNMP agent: ${item.agent.name}`);
    }
  });
  reg('snmpExplorer.testAgent', async (item?: AgentTreeItem) => {
    const agent = item?.agent;
    if (!agent) { return; }
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Testing ${agent.name}…` },
        () => testAgent(agent));
    } catch (err) {
      await showError(`testing ${agent.name}`, err);
    }
  });

  // -------------------------------------------------------------- operations
  reg('snmpExplorer.get', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, true);
    if (arg && oid === undefined) { return; }
    await runRequest('get', oid);
  });
  reg('snmpExplorer.getNext', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, false);
    await runRequest('getnext', oid);
  });
  reg('snmpExplorer.getBulk', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, false);
    await runRequest('getbulk', oid);
  });
  reg('snmpExplorer.walk', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, false);
    await runWalk(oid);
  });
  reg('snmpExplorer.set', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, true);
    if (arg && oid === undefined) { return; }
    await runSet(oid);
  });
  reg('snmpExplorer.tableView', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, false);
    if (oid) { await showTableView(oid); }
    else {
      const input = await vscode.window.showInputBox({
        title: 'Table OID', prompt: 'Table or entry object name / OID, e.g. ifTable',
        ignoreFocusOut: true,
      });
      if (input) {
        const resolved = state.resolveLocal(input);
        if (resolved) { await showTableView(resolved.oid); }
        else { void vscode.window.showErrorMessage(`Could not resolve "${input}".`); }
      }
    }
  });
  reg('snmpExplorer.addToWatch', async (arg?: OidArg) => {
    const oid = await oidFromArg(arg, true);
    if (!oid) {
      const input = await vscode.window.showInputBox({
        title: 'Watch object', prompt: 'Object name or OID to poll, e.g. ifInOctets.1',
        ignoreFocusOut: true,
      });
      if (!input) { return; }
      const resolved = state.resolveLocal(input);
      if (!resolved) {
        void vscode.window.showErrorMessage(`Could not resolve "${input}".`);
        return;
      }
      await addToWatch(resolved.oid, resolved.name);
      return;
    }
    await addToWatch(oid, state.nameForOid(oid));
  });
  reg('snmpExplorer.openWatch', () => openWatchPanel());

  // ------------------------------------------------------------------- traps
  reg('snmpExplorer.startTraps', async () => { await startTraps(); });
  reg('snmpExplorer.stopTraps', async () => { await stopTraps(); });
  reg('snmpExplorer.clearTraps', () => clearTraps());
  reg('snmpExplorer.showTrapDetails', (item?: TrapTreeItem) => {
    if (item?.trap) { showTrapDetails(item.trap); }
  });

  // --------------------------------------------------------------- simulator
  reg('snmpExplorer.startSimulator', async () => { await startSimulator(); });
  reg('snmpExplorer.stopSimulator', async () => { await stopSimulator(); });
  reg('snmpExplorer.openSimulator', () => openSimulatorPanel());

  // ----------------------------------------------------------------- history
  reg('snmpExplorer.showHistoryEntry', (item?: HistoryTreeItem) => {
    if (!item?.entry) { return; }
    const entry = item.entry;
    const agent: AgentProfile = getAgent(entry.agentId) ?? {
      id: entry.agentId ?? '', name: entry.agentName, host: entry.host, port: 161,
      network: 'udp', version: 'v2c', timeoutMs: 3000, retries: 1,
    };
    showResults({
      agent, op: entry.op, oid: entry.oid, oidName: entry.oidName ?? state.nameForOid(entry.oid),
      varbinds: entry.varbinds, truncated: entry.truncated,
      cli: entry.op === 'walk' || entry.op === 'table'
        ? snmpWalkCli(agent, entry.oid, agent.version !== 'v1')
        : snmpGetCli(agent, [entry.oid]),
    });
  });
  reg('snmpExplorer.replayHistory', async (item?: HistoryTreeItem) => {
    if (!item?.entry) { return; }
    const entry = item.entry;
    if (entry.op === 'set') {
      void vscode.window.showWarningMessage('SET requests are not replayed (they write to the device). Use SNMP: SET… explicitly.');
      return;
    }
    if (entry.op === 'walk') { await runWalk(entry.oid, entry.agentId); }
    else if (entry.op === 'table') { await showTableView(entry.oid, entry.agentId); }
    else if (entry.op === 'getnext' || entry.op === 'getbulk' || entry.op === 'get') {
      await runRequest(entry.op, entry.oid, entry.agentId);
    }
  });
  reg('snmpExplorer.diffHistory', async () => { await diffHistory(); });
  reg('snmpExplorer.clearHistory', async () => {
    const confirm = await vscode.window.showWarningMessage(
      'Clear all SNMP request history and snapshots?', { modal: true }, 'Clear');
    if (confirm === 'Clear') { await clearHistory(); }
  });

  // ------------------------------------------------------------------ misc
  reg('snmpExplorer.generateGo', async (uri?: vscode.Uri) => { await generateGoCode(uri); });
  reg('snmpExplorer.pingHelper', async () => {
    try {
      const info = await state.helper.ping();
      void vscode.window.showInformationMessage(
        `SNMP helper ${info.version} ready (protocols: ${info.protocols.join(', ')}).`);
    } catch (err) {
      await showError('pinging helper', err);
    }
  });
  reg('snmpExplorer.restartHelper', async () => {
    try {
      await state.helper.restart();
      const info = await state.helper.ping();
      void vscode.window.showInformationMessage(`SNMP helper restarted (version ${info.version}).`);
    } catch (err) {
      await showError('restarting helper', err);
    }
  });

  state.output.appendLine('SNMP Explorer activated.');
  void autoLoadWorkspaceMibs();
}

export async function deactivate(): Promise<void> {
  disposeWatch();
  await stopTraps().catch(() => undefined);
  await stopSimulator().catch(() => undefined);
  state.helper?.dispose();
}
