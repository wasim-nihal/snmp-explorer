import * as vscode from 'vscode';
import { Varbind, WatchItem } from './core/types';
import { numericValue, seriesStats, sparklinePoints } from './core/sparkline';
import { getAgent, requireAgent, targetFor } from './agents';
import { config, state } from './state';
import { escapeHtml, newId, webviewPage } from './webviewUtil';

const WATCH_KEY = 'snmpExplorer.watchItems';
const MAX_POINTS = 180;

interface WatchSeries {
  values: number[];
  lastValue: string;
  lastType: string;
  lastError?: string;
  lastPoll?: number;
  polling: boolean;
}

let ctx: vscode.ExtensionContext;
const series = new Map<string, WatchSeries>();
let timer: NodeJS.Timeout | undefined;
let panel: vscode.WebviewPanel | undefined;

export function initWatch(context: vscode.ExtensionContext): void {
  ctx = context;
  ensureTimer();
}

export function listWatchItems(): WatchItem[] {
  return ctx.globalState.get<WatchItem[]>(WATCH_KEY, []);
}

async function saveWatchItems(items: WatchItem[]): Promise<void> {
  await ctx.globalState.update(WATCH_KEY, items);
  renderPanel();
}

export async function addToWatch(oid: string, name: string, agentId?: string): Promise<void> {
  const intervalStr = await vscode.window.showInputBox({
    title: `Watch ${name}`,
    prompt: 'Poll interval in seconds',
    value: String(config().get<number>('watchDefaultIntervalSeconds', 5)),
    validateInput: (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= 3600 ? undefined : 'Enter an integer between 1 and 3600';
    },
    ignoreFocusOut: true,
  });
  if (intervalStr === undefined) { return; }
  const items = listWatchItems();
  if (items.some((i) => i.oid === oid && i.agentId === agentId)) {
    void vscode.window.showInformationMessage(`${name} is already on the watch list.`);
    openWatchPanel();
    return;
  }
  items.push({ id: newId(), oid, name, agentId, intervalSec: Number(intervalStr), paused: false });
  await saveWatchItems(items);
  openWatchPanel();
  void pollDue(true);
}

function ensureTimer(): void {
  if (timer) { return; }
  timer = setInterval(() => { void pollDue(false); }, 1000);
}

export function disposeWatch(): void {
  if (timer) { clearInterval(timer); timer = undefined; }
}

async function pollDue(force: boolean): Promise<void> {
  const now = Date.now();
  for (const item of listWatchItems()) {
    if (item.paused && !force) { continue; }
    let s = series.get(item.id);
    if (!s) {
      s = { values: [], lastValue: '', lastType: '', polling: false };
      series.set(item.id, s);
    }
    if (s.polling) { continue; }
    if (!force && s.lastPoll && now - s.lastPoll < item.intervalSec * 1000) { continue; }
    s.polling = true;
    s.lastPoll = now;
    void pollOne(item, s).finally(() => {
      s.polling = false;
      renderPanel();
    });
  }
}

async function pollOne(item: WatchItem, s: WatchSeries): Promise<void> {
  try {
    const agent = getAgent(item.agentId) ?? await requireAgent(item.agentId);
    if (!agent) { s.lastError = 'No agent profile'; return; }
    const target = await targetFor(agent);
    const result = await state.helper.call<{ varbinds: Varbind[]; errorStatus?: string }>(
      'snmp.request', { target, op: 'get', oids: [item.oid] },
      target.timeoutMs * (target.retries + 1) + 5000);
    if (result.errorStatus) { s.lastError = result.errorStatus; return; }
    const vb = result.varbinds[0];
    if (!vb) { s.lastError = 'No value returned'; return; }
    s.lastValue = vb.value;
    s.lastType = vb.type;
    s.lastError = undefined;
    const num = numericValue(vb.value);
    if (num !== undefined) {
      s.values.push(num);
      if (s.values.length > MAX_POINTS) { s.values.splice(0, s.values.length - MAX_POINTS); }
    }
  } catch (err) {
    s.lastError = err instanceof Error ? err.message : String(err);
  }
}

export function openWatchPanel(): void {
  if (!panel) {
    panel = vscode.window.createWebviewPanel(
      'snmpWatch', 'SNMP Watch', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    panel.onDidDispose(() => { panel = undefined; });
    panel.webview.onDidReceiveMessage(async (msg: { type: string; id?: string }) => {
      const items = listWatchItems();
      if (msg.type === 'remove' && msg.id) {
        series.delete(msg.id);
        await saveWatchItems(items.filter((i) => i.id !== msg.id));
      } else if (msg.type === 'togglePause' && msg.id) {
        await saveWatchItems(items.map((i) => i.id === msg.id ? { ...i, paused: !i.paused } : i));
      } else if (msg.type === 'clearSeries' && msg.id) {
        const s = series.get(msg.id);
        if (s) { s.values = []; }
        renderPanel();
      } else if (msg.type === 'pollNow') {
        await pollDue(true);
      } else if (msg.type === 'clearAll') {
        series.clear();
        await saveWatchItems([]);
      }
    });
  }
  renderPanel();
  panel.reveal();
  void pollDue(true);
}

function renderPanel(): void {
  if (!panel) { return; }
  const items = listWatchItems();
  const cards = items.map((item) => {
    const s = series.get(item.id);
    const agent = getAgent(item.agentId);
    const stats = s ? seriesStats(s.values) : undefined;
    const points = s ? sparklinePoints(s.values, 260, 48) : '';
    const spark = points
      ? `<svg width="260" height="48" viewBox="0 0 260 48" role="img" aria-label="trend">
           <polyline points="${points}" fill="none" stroke="var(--vscode-charts-blue, #4da3ff)" stroke-width="1.5"/>
         </svg>`
      : '<p class="muted">No numeric samples yet.</p>';
    return `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap">
        <div><strong>${escapeHtml(item.name)}</strong>
          <span class="muted mono">${escapeHtml(item.oid)}</span><br>
          <span class="muted">${agent ? escapeHtml(agent.name) : 'active agent'} · every ${item.intervalSec}s${item.paused ? ' · paused' : ''}</span>
        </div>
        <div style="text-align:right">
          <div style="font-size:1.4em" class="mono">${s?.lastValue ? escapeHtml(s.lastValue) : '—'}</div>
          <div class="muted">${s?.lastType ? escapeHtml(s.lastType) : ''}</div>
        </div>
      </div>
      ${s?.lastError ? `<p class="removed">${escapeHtml(s.lastError)}</p>` : ''}
      ${spark}
      ${stats ? `<p class="muted">min ${stats.min} · avg ${stats.avg.toFixed(2)} · max ${stats.max} · ${stats.count} samples</p>` : ''}
      <div class="toolbar">
        <button data-action="togglePause" data-id="${item.id}" class="secondary">${item.paused ? 'Resume' : 'Pause'}</button>
        <button data-action="clearSeries" data-id="${item.id}" class="secondary">Clear series</button>
        <button data-action="remove" data-id="${item.id}" class="secondary">Remove</button>
      </div>
    </div>`;
  }).join('');
  panel.webview.html = webviewPage('SNMP Watch', `
    <h1>SNMP Watch</h1>
    <p class="muted">Live polling of selected objects. Add items from the MIB Browser
      (right-click → Watch) or from a results table. Polling pauses when VS Code closes;
      the list itself is remembered.</p>
    <div class="toolbar">
      <button id="pollNow">Poll now</button>
      <button id="clearAll" class="secondary">Clear watch list</button>
    </div>
    ${items.length ? cards : '<p>Watch list is empty.</p>'}`,
    `const vscode = acquireVsCodeApi();
     document.getElementById('pollNow').addEventListener('click', () => vscode.postMessage({ type: 'pollNow' }));
     document.getElementById('clearAll').addEventListener('click', () => vscode.postMessage({ type: 'clearAll' }));
     document.querySelectorAll('button[data-action]').forEach(b =>
       b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.action, id: b.dataset.id })));`);
}
