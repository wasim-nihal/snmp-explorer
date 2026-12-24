import * as vscode from 'vscode';
import { AgentProfile, MibObject, Varbind } from './core/types';
import { snmpGetCli, snmpGetNextCli, snmpSetCli, snmpWalkCli, varbindsToCsv } from './core/cli';
import { syntaxToSetType, validateOidInput, validateSetValue } from './core/validate';
import { normalizeOid } from './core/oid';
import { requireAgent, targetFor } from './agents';
import { recordHistory } from './history';
import { addToWatch } from './watch';
import { showTableView } from './tableView';
import { config, state } from './state';
import { escapeHtml, saveTextFile, webviewPage } from './webviewUtil';
import { showError } from './helperClient';

export type RequestOp = 'get' | 'getnext' | 'getbulk' | 'set';

/** Resolve free-form input to a numeric OID, asking the helper if needed. */
export async function resolveQuery(query: string): Promise<{ oid: string; name: string } | undefined> {
  const local = state.resolveLocal(query);
  if (local) { return local; }
  try {
    const remote = await state.helper.call<{ oid: string; name: string }>('mib.resolve', { query });
    return { oid: normalizeOid(remote.oid), name: remote.name };
  } catch {
    return undefined;
  }
}

async function promptOid(title: string, initial = ''): Promise<{ oid: string; name: string } | undefined> {
  const input = await vscode.window.showInputBox({
    title,
    prompt: 'Object name (e.g. sysDescr, ifDescr.3) or numeric OID',
    value: initial,
    validateInput: validateOidInput,
    ignoreFocusOut: true,
  });
  if (!input) { return undefined; }
  const resolved = await resolveQuery(input);
  if (!resolved) {
    void vscode.window.showErrorMessage(
      `Could not resolve "${input}". Load the MIB that defines it, or use a numeric OID.`);
  }
  return resolved;
}

function annotate(varbinds: Varbind[]): Varbind[] {
  return varbinds.map((v) => ({ ...v, name: v.name ?? state.nameForOid(v.oid) }));
}

function enumAnnotate(vb: Varbind): string {
  const obj = state.objectForOid(vb.oid);
  const hit = obj?.enums?.find((e) => String(e.value) === vb.value.trim());
  return hit ? `${vb.value} (${hit.name})` : vb.value;
}

interface ResultContext {
  agent: AgentProfile;
  op: string;
  oid: string;
  oidName: string;
  varbinds: Varbind[];
  truncated?: boolean;
  cli: string;
}

export function showResults(result: ResultContext): void {
  const title = `${result.op.toUpperCase()} ${result.oidName}`;
  const panel = vscode.window.createWebviewPanel(
    'snmpResults', title, vscode.ViewColumn.Active, { enableScripts: true });
  const rows = result.varbinds.map((vb, i) => `<tr>
      <td class="mono">${escapeHtml(vb.name ?? state.nameForOid(vb.oid))}<br>
        <span class="muted">${escapeHtml(vb.oid)}</span></td>
      <td>${escapeHtml(vb.type)}</td>
      <td>${escapeHtml(enumAnnotate(vb))}</td>
      <td><button data-watch="${i}" class="secondary" title="Add to watch list">Watch</button></td>
    </tr>`).join('');
  panel.webview.html = webviewPage(title, `
    <h1>${escapeHtml(result.op.toUpperCase())} ${escapeHtml(result.oidName)}</h1>
    <p class="muted">${escapeHtml(result.agent.name)} (${escapeHtml(result.agent.host)}:${result.agent.port},
      ${escapeHtml(result.agent.version)}) · ${result.varbinds.length} varbind(s)
      ${result.truncated ? '· <span class="changed">truncated at the configured limit</span>' : ''}</p>
    <div class="toolbar">
      <button id="copyCli">Copy as net-snmp CLI</button>
      <button id="exportJson" class="secondary">Export JSON</button>
      <button id="exportCsv" class="secondary">Export CSV</button>
      <button id="table" class="secondary">Open as Table</button>
      <input type="text" id="filter" placeholder="Filter results…" aria-label="Filter results">
    </div>
    <p class="muted mono" style="word-break:break-all">${escapeHtml(result.cli)}</p>
    ${result.varbinds.length
      ? `<table id="results"><thead><tr><th>Object</th><th>Type</th><th>Value</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : '<p>No varbinds returned.</p>'}`,
    `const vscode = acquireVsCodeApi();
     document.getElementById('copyCli').addEventListener('click', () => vscode.postMessage({ type: 'copyCli' }));
     document.getElementById('exportJson').addEventListener('click', () => vscode.postMessage({ type: 'json' }));
     document.getElementById('exportCsv').addEventListener('click', () => vscode.postMessage({ type: 'csv' }));
     document.getElementById('table').addEventListener('click', () => vscode.postMessage({ type: 'table' }));
     document.querySelectorAll('button[data-watch]').forEach(b =>
       b.addEventListener('click', () => vscode.postMessage({ type: 'watch', index: Number(b.dataset.watch) })));
     document.getElementById('filter').addEventListener('input', (e) => {
       const q = e.target.value.toLowerCase();
       document.querySelectorAll('#results tbody tr').forEach(tr => {
         tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
       });
     });`);
  panel.webview.onDidReceiveMessage(async (msg: { type: string; index?: number }) => {
    if (msg.type === 'copyCli') {
      await vscode.env.clipboard.writeText(result.cli);
      void vscode.window.showInformationMessage(
        'CLI command copied. Secrets are placeholders: set $SNMP_COMMUNITY / $SNMP_AUTH_PASS / $SNMP_PRIV_PASS in your shell.');
    } else if (msg.type === 'json') {
      await saveTextFile('snmp-result.json', JSON.stringify({
        op: result.op, oid: result.oid, agent: result.agent.name, host: result.agent.host,
        varbinds: result.varbinds,
      }, null, 2), { JSON: ['json'] });
    } else if (msg.type === 'csv') {
      await saveTextFile('snmp-result.csv', varbindsToCsv(result.varbinds), { CSV: ['csv'] });
    } else if (msg.type === 'table') {
      await showTableView(result.oid, result.agent.id);
    } else if (msg.type === 'watch' && msg.index !== undefined) {
      const vb = result.varbinds[msg.index];
      if (vb) { await addToWatch(vb.oid, vb.name ?? state.nameForOid(vb.oid), result.agent.id); }
    }
  });
}

/**
 * Run GET/GETNEXT/GETBULK. `oidArg` may be a numeric OID (from the tree);
 * when omitted the user is prompted. Scalars get an automatic .0 instance
 * for GET when invoked from the tree (caller passes the instance OID).
 */
export async function runRequest(op: Exclude<RequestOp, 'set'>, oidArg?: string, agentId?: string): Promise<void> {
  const agent = await requireAgent(agentId);
  if (!agent) { return; }
  const resolved = oidArg
    ? { oid: normalizeOid(oidArg), name: state.nameForOid(oidArg) }
    : await promptOid(`SNMP ${op.toUpperCase()} on ${agent.name}`);
  if (!resolved) { return; }
  if (op === 'getbulk' && agent.version === 'v1') {
    void vscode.window.showWarningMessage('GETBULK is not available in SNMPv1; use WALK instead.');
    return;
  }
  try {
    const target = await targetFor(agent);
    const params: Record<string, unknown> = { target, op, oids: [resolved.oid] };
    if (op === 'getbulk') { params.maxRepetitions = 10; }
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `${op.toUpperCase()} ${resolved.name}…` },
      () => state.helper.call<{ varbinds: Varbind[]; errorStatus?: string; errorIndex?: number }>(
        'snmp.request', params, target.timeoutMs * (target.retries + 1) + 15000),
    );
    if (result.errorStatus) {
      throw new Error(`Agent returned ${result.errorStatus}${result.errorIndex ? ` at varbind ${result.errorIndex}` : ''}`);
    }
    const varbinds = annotate(result.varbinds);
    await recordHistory({
      op, agentId: agent.id, agentName: agent.name, host: agent.host,
      oid: resolved.oid, oidName: resolved.name, varbinds,
    });
    const cli = op === 'getnext' ? snmpGetNextCli(agent, [resolved.oid]) : snmpGetCli(agent, [resolved.oid]);
    showResults({ agent, op, oid: resolved.oid, oidName: resolved.name, varbinds, cli });
  } catch (err) {
    await recordHistory({
      op, agentId: agent.id, agentName: agent.name, host: agent.host,
      oid: resolved.oid, oidName: resolved.name, varbinds: [],
      error: err instanceof Error ? err.message : String(err),
    });
    await showError(`${op.toUpperCase()} ${resolved.name}`, err);
  }
}

export async function runWalk(oidArg?: string, agentId?: string): Promise<void> {
  const agent = await requireAgent(agentId);
  if (!agent) { return; }
  const resolved = oidArg
    ? { oid: normalizeOid(oidArg), name: state.nameForOid(oidArg) }
    : await promptOid(`SNMP WALK on ${agent.name}`, '1.3.6.1.2.1.1');
  if (!resolved) { return; }
  try {
    const target = await targetFor(agent);
    const bulk = agent.version !== 'v1';
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Walking ${resolved.name} on ${agent.name}…` },
      () => state.helper.call<{ varbinds: Varbind[]; truncated: boolean }>('snmp.walk', {
        target, rootOid: resolved.oid, bulk,
        maxVarbinds: config().get<number>('walkMaxVarbinds', 10000),
      }, target.timeoutMs * (target.retries + 1) + 120000),
    );
    const varbinds = annotate(result.varbinds);
    await recordHistory({
      op: 'walk', agentId: agent.id, agentName: agent.name, host: agent.host,
      oid: resolved.oid, oidName: resolved.name, varbinds, truncated: result.truncated,
    });
    showResults({
      agent, op: 'walk', oid: resolved.oid, oidName: resolved.name, varbinds,
      truncated: result.truncated, cli: snmpWalkCli(agent, resolved.oid, bulk),
    });
  } catch (err) {
    await recordHistory({
      op: 'walk', agentId: agent.id, agentName: agent.name, host: agent.host,
      oid: resolved.oid, oidName: resolved.name, varbinds: [],
      error: err instanceof Error ? err.message : String(err),
    });
    await showError(`WALK ${resolved.name}`, err);
  }
}

/** Type-aware SET: enum QuickPick when the MIB defines enumerations. */
export async function runSet(oidArg?: string, agentId?: string): Promise<void> {
  const agent = await requireAgent(agentId);
  if (!agent) { return; }
  const resolved = oidArg
    ? { oid: normalizeOid(oidArg), name: state.nameForOid(oidArg) }
    : await promptOid(`SNMP SET on ${agent.name}`);
  if (!resolved) { return; }
  const obj: MibObject | undefined = state.objectForOid(resolved.oid);
  const type = syntaxToSetType(obj?.syntax);
  let value: string | undefined;
  if (obj?.enums?.length) {
    const picked = await vscode.window.showQuickPick(
      obj.enums.map((e) => ({ label: e.name, description: String(e.value), value: String(e.value) })),
      { title: `SET ${resolved.name} (${obj.syntax ?? type})`, ignoreFocusOut: true });
    value = picked?.value;
  } else {
    value = await vscode.window.showInputBox({
      title: `SET ${resolved.name}`,
      prompt: `New value (${obj?.syntax ?? type}) on ${agent.name}. This writes to the device.`,
      validateInput: (v) => validateSetValue(type, v),
      ignoreFocusOut: true,
    });
  }
  if (value === undefined) { return; }
  const confirm = await vscode.window.showWarningMessage(
    `SET ${resolved.name} (${resolved.oid}) = ${value} on ${agent.name} (${agent.host})?`,
    { modal: true }, 'SET');
  if (confirm !== 'SET') { return; }
  try {
    const target = await targetFor(agent);
    const result = await state.helper.call<{ varbinds: Varbind[]; errorStatus?: string; errorIndex?: number }>(
      'snmp.request',
      { target, op: 'set', oids: [resolved.oid], varbinds: [{ oid: resolved.oid, type, value }] },
      target.timeoutMs * (target.retries + 1) + 15000);
    if (result.errorStatus) {
      throw new Error(`Agent returned ${result.errorStatus}${result.errorIndex ? ` at varbind ${result.errorIndex}` : ''}`);
    }
    const varbinds = annotate(result.varbinds);
    await recordHistory({
      op: 'set', agentId: agent.id, agentName: agent.name, host: agent.host,
      oid: resolved.oid, oidName: resolved.name, varbinds,
    });
    showResults({
      agent, op: 'set', oid: resolved.oid, oidName: resolved.name, varbinds,
      cli: snmpSetCli(agent, [{ oid: resolved.oid, type, value }]),
    });
  } catch (err) {
    await showError(`SET ${resolved.name}`, err);
  }
}
