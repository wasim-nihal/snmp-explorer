import * as vscode from 'vscode';

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) { out += chars[Math.floor(Math.random() * chars.length)]; }
  return out;
}

/** Wrap body HTML in a themed, CSP-locked webview document. */
export function webviewPage(title: string, body: string, script = ''): string {
  const n = nonce();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${n}'; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size);
         color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 12px 16px; }
  h1 { font-size: 1.3em; } h2 { font-size: 1.1em; margin-top: 1.2em; }
  table { border-collapse: collapse; width: 100%; margin: 8px 0; }
  th, td { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left;
           vertical-align: top; word-break: break-word; }
  th { background: var(--vscode-editorWidget-background); position: sticky; top: 0; }
  tr:nth-child(even) td { background: var(--vscode-list-hoverBackground); }
  code, .mono { font-family: var(--vscode-editor-font-family); }
  .muted { color: var(--vscode-descriptionForeground); }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground);
           border: none; padding: 5px 12px; cursor: pointer; border-radius: 3px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground);
                     color: var(--vscode-button-secondaryForeground); }
  .added { color: var(--vscode-gitDecoration-addedResourceForeground, #3fb950); }
  .removed { color: var(--vscode-gitDecoration-deletedResourceForeground, #f85149); }
  .changed { color: var(--vscode-gitDecoration-modifiedResourceForeground, #d29922); }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px 14px; margin: 10px 0; }
  input[type="text"] { background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); padding: 4px 6px; }
</style>
</head>
<body>
${body}
${script ? `<script nonce="${n}">${script}</script>` : ''}
</body>
</html>`;
}

export const VSCODE_API_SCRIPT = `const vscode = acquireVsCodeApi();`;

/** Prompt for a save location and write text there. Returns true if saved. */
export async function saveTextFile(defaultName: string, content: string, filters: Record<string, string[]>): Promise<boolean> {
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(defaultName),
    filters,
  });
  if (!uri) { return false; }
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
  void vscode.window.showInformationMessage(`Saved ${uri.fsPath}`);
  return true;
}

export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}
