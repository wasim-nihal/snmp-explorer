import * as vscode from 'vscode';
import { MibObject } from './core/types';
import { syntaxToSetType } from './core/validate';
import { config, state } from './state';
import { escapeHtml, webviewPage } from './webviewUtil';
import { showError } from './helperClient';

interface SimObject { oid: string; name: string; type: string; value: string; access: string; }

let running = false;
let simPort = 0;
let simCommunity = 'public';
let simNetwork: 'udp' | 'tcp' = 'udp';
let simObjects: SimObject[] = [];
let panel: vscode.WebviewPanel | undefined;
let statusBar: vscode.StatusBarItem | undefined;

export function isSimulatorRunning(): boolean { return running; }

function defaultValue(obj: MibObject): string {
  if (obj.enums?.length) { return String(obj.enums[0].value); }
  const type = syntaxToSetType(obj.syntax);
  switch (obj.name) {
    case 'sysDescr': return 'SNMP Explorer simulated agent';
    case 'sysName': return 'simulated-agent';
    case 'sysContact': return 'admin@example.com';
    case 'sysLocation': return 'VS Code';
    case 'sysObjectID': return '1.3.6.1.4.1.99999';
    case 'ifNumber': return '2';
    default: break;
  }
  switch (type) {
    case 'integer': case 'counter32': case 'gauge32': case 'counter64': case 'timeTicks': return '0';
    case 'ipAddress': return '127.0.0.1';
    case 'oid': return '1.3.6.1.4.1.99999';
    default: return obj.name;
  }
}

/** Build the simulator object set from loaded MIB scalars (instance OIDs). */
export function buildSimObjects(): SimObject[] {
  const seen = new Set<string>();
  const out: SimObject[] = [];
  for (const obj of state.objects) {
    if (obj.kind !== 'scalar') { continue; }
    const oid = `${obj.oid}.0`;
    if (seen.has(oid)) { continue; }
    seen.add(oid);
    out.push({
      oid,
      name: obj.name,
      type: syntaxToSetType(obj.syntax),
      value: defaultValue(obj),
      access: obj.access ?? 'read-only',
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function updateStatusBar(): void {
  if (!statusBar) {
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 89);
    statusBar.command = 'snmpExplorer.openSimulator';
  }
  if (running) {
    statusBar.text = `$(debug-start) Sim agent :${simPort}`;
    statusBar.tooltip = 'SNMP simulator running — click to open';
    statusBar.show();
  } else {
    statusBar.hide();
  }
}

async function pushToHelper(): Promise<void> {
  await state.helper.call('simulator.start', {
    port: simPort,
    network: simNetwork,
    community: simCommunity,
    objects: simObjects.map((o) => ({ oid: o.oid, type: o.type, value: o.value, access: o.access })),
  }, 15000);
}

/**
 * Start a mock agent serving the loaded MIB scalars. Values are editable
 * in the simulator panel; edits restart the mock agent with new values.
 * Point an agent profile (127.0.0.1, simulator port) at it to test
 * GET/WALK/SET without hardware.
 */
export async function startSimulator(): Promise<void> {
  if (running) { openSimulatorPanel(); return; }
  const portStr = await vscode.window.showInputBox({
    title: 'Simulator port',
    prompt: 'Port for the mock agent (unprivileged, e.g. 1161)',
    value: String(config().get<number>('simulatorPort', 1161)),
    validateInput: (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= 65535 ? undefined : 'Enter a port between 1 and 65535';
    },
    ignoreFocusOut: true,
  });
  if (portStr === undefined) { return; }
  const community = await vscode.window.showInputBox({
    title: 'Simulator community',
    value: config().get<string>('simulatorCommunity', 'public'),
    ignoreFocusOut: true,
  });
  if (community === undefined) { return; }
  const network = await vscode.window.showQuickPick(
    [{ label: 'udp' as const, description: 'Standard SNMP transport' },
     { label: 'tcp' as const, description: 'SNMP over TCP' }],
    { title: 'Simulator transport', ignoreFocusOut: true });
  if (!network) { return; }
  simNetwork = network.label;
  simPort = Number(portStr);
  simCommunity = community || 'public';
  if (!simObjects.length) { simObjects = buildSimObjects(); }
  try {
    await pushToHelper();
    running = true;
    updateStatusBar();
    openSimulatorPanel();
    void vscode.window.showInformationMessage(
      `Simulated agent running on ${simNetwork}/${simPort} (community "${simCommunity}", ${simObjects.length} objects). ` +
      'Add an agent profile for 127.0.0.1 to query it.');
  } catch (err) {
    await showError('starting simulator', err);
  }
}

export async function stopSimulator(): Promise<void> {
  if (!running) { return; }
  try {
    await state.helper.call('simulator.stop', {}, 10000);
  } catch (err) {
    state.output.appendLine(`[simulator] stop failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  running = false;
  updateStatusBar();
  renderPanel();
  void vscode.window.showInformationMessage('Simulated agent stopped.');
}

export function openSimulatorPanel(): void {
  if (!panel) {
    panel = vscode.window.createWebviewPanel(
      'snmpSimulator', 'SNMP Simulator', vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true });
    panel.onDidDispose(() => { panel = undefined; });
    panel.webview.onDidReceiveMessage(async (msg: { type: string; oid?: string }) => {
      if (msg.type === 'start') { await startSimulator(); }
      else if (msg.type === 'stop') { await stopSimulator(); }
      else if (msg.type === 'edit' && msg.oid) { await editValue(msg.oid); }
      else if (msg.type === 'rebuild') {
        simObjects = buildSimObjects();
        if (running) { await restartWithValues(); }
        renderPanel();
      }
    });
  }
  renderPanel();
  panel.reveal();
}

async function restartWithValues(): Promise<void> {
  try {
    await state.helper.call('simulator.stop', {}, 10000).catch(() => undefined);
    await pushToHelper();
  } catch (err) {
    running = false;
    updateStatusBar();
    await showError('restarting simulator with edited values', err);
  }
}

async function editValue(oid: string): Promise<void> {
  const obj = simObjects.find((o) => o.oid === oid);
  if (!obj) { return; }
  const value = await vscode.window.showInputBox({
    title: `Simulator value: ${obj.name}`,
    prompt: `${obj.oid} (${obj.type})`,
    value: obj.value,
    ignoreFocusOut: true,
  });
  if (value === undefined) { return; }
  obj.value = value;
  if (running) { await restartWithValues(); }
  renderPanel();
}

function renderPanel(): void {
  if (!panel) { return; }
  if (!simObjects.length) { simObjects = buildSimObjects(); }
  const rows = simObjects.map((o) => `<tr>
      <td class="mono">${escapeHtml(o.name)}<br><span class="muted">${escapeHtml(o.oid)}</span></td>
      <td>${escapeHtml(o.type)}</td>
      <td>${escapeHtml(o.access)}</td>
      <td class="mono">${escapeHtml(o.value)}</td>
      <td><button data-edit="${escapeHtml(o.oid)}" class="secondary">Edit</button></td>
    </tr>`).join('');
  panel.webview.html = webviewPage('SNMP Simulator', `
    <h1>SNMP agent simulator</h1>
    <p>${running
      ? `<span class="added">Running</span> on ${simNetwork}/${simPort}, community <code>${escapeHtml(simCommunity)}</code>.
         Query it with an agent profile pointing at 127.0.0.1:${simPort}.`
      : '<span class="muted">Stopped.</span> Start it to serve the scalars below as a mock agent — no hardware needed.'}</p>
    <p class="muted">Objects come from the loaded MIBs (built-ins plus workspace MIBs).
      Editing a value restarts the mock agent with the new value set.
      Load more MIBs, then “Rebuild from MIBs”, to widen the simulated tree.</p>
    <div class="toolbar">
      ${running ? '<button id="stop">Stop simulator</button>' : '<button id="start">Start simulator</button>'}
      <button id="rebuild" class="secondary">Rebuild from MIBs</button>
      <input type="text" id="filter" placeholder="Filter objects…" aria-label="Filter objects">
    </div>
    <table id="objs"><thead><tr><th>Object</th><th>Type</th><th>Access</th><th>Value</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`,
    `const vscode = acquireVsCodeApi();
     const start = document.getElementById('start');
     if (start) start.addEventListener('click', () => vscode.postMessage({ type: 'start' }));
     const stop = document.getElementById('stop');
     if (stop) stop.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
     document.getElementById('rebuild').addEventListener('click', () => vscode.postMessage({ type: 'rebuild' }));
     document.querySelectorAll('button[data-edit]').forEach(b =>
       b.addEventListener('click', () => vscode.postMessage({ type: 'edit', oid: b.dataset.edit })));
     document.getElementById('filter').addEventListener('input', (e) => {
       const q = e.target.value.toLowerCase();
       document.querySelectorAll('#objs tbody tr').forEach(tr => {
         tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
       });
     });`);
}
