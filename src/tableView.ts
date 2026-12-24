import * as vscode from 'vscode';
import { AgentProfile, Varbind } from './core/types';
import { inferColumns, reconstructTable, TableColumn, tableToCsv } from './core/table';
import { normalizeOid, parentOid } from './core/oid';
import { requireAgent, targetFor } from './agents';
import { recordHistory } from './history';
import { config, state } from './state';
import { escapeHtml, saveTextFile, webviewPage } from './webviewUtil';
import { showError } from './helperClient';

/** Column definitions for a table/entry OID from the loaded MIBs. */
export function columnsFor(rootOid: string): { entryOid: string; columns: TableColumn[] } {
  const root = normalizeOid(rootOid);
  const obj = state.byOid.get(root);
  const entryOid = obj?.kind === 'table'
    ? (state.objects.find((o) => o.kind === 'entry' && parentOid(o.oid) === root)?.oid ?? root)
    : root;
  const columns = state.objects
    .filter((o) => parentOid(o.oid) === entryOid && (o.kind === 'column' || o.kind === 'scalar'))
    .map((o) => ({ oid: o.oid, name: o.name }));
  return { entryOid, columns };
}

/**
 * Walk a table and reconstruct rows/columns into a grid. This is the
 * "table view" differentiator: index suffixes become rows, column
 * objects become grid columns, enum values are annotated.
 */
export async function showTableView(rootOid: string, agentId?: string): Promise<void> {
  const agent = await requireAgent(agentId);
  if (!agent) { return; }
  const { entryOid, columns } = columnsFor(rootOid);
  const walkRoot = columns.length ? entryOid : rootOid;
  try {
    const target = await targetFor(agent);
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Walking table ${state.nameForOid(rootOid)} on ${agent.name}…`, cancellable: false },
      () => state.helper.call<{ varbinds: Varbind[]; truncated: boolean }>('snmp.walk', {
        target, rootOid: walkRoot, bulk: agent.version !== 'v1',
        maxVarbinds: config().get<number>('walkMaxVarbinds', 10000),
      }, target.timeoutMs * (target.retries + 1) + 120000),
    );
    const varbinds = result.varbinds.map((v) => ({ ...v, name: v.name ?? state.nameForOid(v.oid) }));
    const cols = columns.length ? columns : inferColumns(varbinds, walkRoot);
    if (!cols.length) {
      void vscode.window.showWarningMessage(
        `No table cells returned under ${state.nameForOid(rootOid)} — is it a table/entry OID?`);
      return;
    }
    const table = reconstructTable(varbinds, cols);
    await recordHistory({
      op: 'table', agentId: agent.id, agentName: agent.name, host: agent.host,
      oid: rootOid, oidName: state.nameForOid(rootOid), varbinds, truncated: result.truncated,
    });
    renderTable(agent, rootOid, table, result.truncated);
  } catch (err) {
    await showError('table view', err);
  }
}

function enumLabel(columnOid: string, value: string): string {
  const obj = state.byOid.get(normalizeOid(columnOid));
  const hit = obj?.enums?.find((e) => String(e.value) === value.trim());
  return hit ? `${value} (${hit.name})` : value;
}

function renderTable(
  agent: AgentProfile,
  rootOid: string,
  table: ReturnType<typeof reconstructTable>,
  truncated: boolean,
): void {
  const title = `${state.nameForOid(rootOid)} — Table`;
  const panel = vscode.window.createWebviewPanel(
    'snmpTable', title, vscode.ViewColumn.Active, { enableScripts: true });
  const header = table.columns.map((c) =>
    `<th title="${escapeHtml(c.oid)}">${escapeHtml(c.name)}</th>`).join('');
  const bodyRows = table.rows.map((row) => `<tr><td class="mono">${escapeHtml(row.index)}</td>${
    table.columns.map((c) => {
      const cell = row.cells.get(normalizeOid(c.oid));
      return `<td>${cell ? escapeHtml(enumLabel(c.oid, cell.value)) : '<span class="muted">—</span>'}</td>`;
    }).join('')
  }</tr>`).join('');
  panel.webview.html = webviewPage(title, `
    <h1>${escapeHtml(state.nameForOid(rootOid))}</h1>
    <p class="muted mono">${escapeHtml(rootOid)}</p>
    <p>${table.rows.length} row(s) × ${table.columns.length} column(s) from ${escapeHtml(agent.name)} (${escapeHtml(agent.host)})
      ${truncated ? '· <span class="changed">walk truncated at the configured limit</span>' : ''}
      ${table.leftover.length ? `· ${table.leftover.length} varbind(s) outside the table columns` : ''}</p>
    <div class="toolbar">
      <button id="csv">Export CSV</button>
      <button id="json" class="secondary">Export JSON</button>
      <input type="text" id="filter" placeholder="Filter rows…" aria-label="Filter rows">
    </div>
    <table id="grid"><thead><tr><th>index</th>${header}</tr></thead><tbody>${bodyRows}</tbody></table>`,
    `const vscode = acquireVsCodeApi();
     document.getElementById('csv').addEventListener('click', () => vscode.postMessage({ type: 'csv' }));
     document.getElementById('json').addEventListener('click', () => vscode.postMessage({ type: 'json' }));
     document.getElementById('filter').addEventListener('input', (e) => {
       const q = e.target.value.toLowerCase();
       document.querySelectorAll('#grid tbody tr').forEach(tr => {
         tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
       });
     });`);
  panel.webview.onDidReceiveMessage(async (msg: { type: string }) => {
    if (msg.type === 'csv') {
      await saveTextFile(`${state.nameForOid(rootOid)}.csv`, tableToCsv(table), { CSV: ['csv'] });
    } else if (msg.type === 'json') {
      const rows = table.rows.map((row) => {
        const obj: Record<string, string> = { index: row.index };
        for (const c of table.columns) {
          obj[c.name] = row.cells.get(normalizeOid(c.oid))?.value ?? '';
        }
        return obj;
      });
      await saveTextFile(`${state.nameForOid(rootOid)}.json`,
        JSON.stringify({ table: state.nameForOid(rootOid), oid: rootOid, agent: agent.name, rows }, null, 2),
        { JSON: ['json'] });
    }
  });
}
