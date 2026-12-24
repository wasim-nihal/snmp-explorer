import * as vscode from 'vscode';
import * as path from 'path';
import { state } from './state';
import { showError } from './helperClient';

/**
 * Generate Go code from a MIB file via the helper's codegen.go
 * (mib2go-style generation) and open it as a new document.
 */
export async function generateGoCode(uri?: vscode.Uri): Promise<void> {
  let fileUri = uri;
  if (!fileUri) {
    const active = vscode.window.activeTextEditor?.document;
    if (active && active.languageId === 'mib' && active.uri.scheme === 'file') {
      fileUri = active.uri;
    }
  }
  if (!fileUri) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { 'MIB files': ['mib', 'my', 'txt'] },
      title: 'Select a MIB file to generate Go code from',
    });
    if (!picked?.length) { return; }
    fileUri = picked[0];
  }
  const base = path.basename(fileUri.fsPath).replace(/\.[^.]*$/, '');
  const defaultPkg = base.toLowerCase().replace(/[^a-z0-9]/g, '') || 'mib';
  const packageName = await vscode.window.showInputBox({
    title: 'Go package name',
    value: defaultPkg,
    validateInput: (v) => /^[a-z][a-z0-9_]*$/.test(v)
      ? undefined : 'Package names are lowercase letters, digits and underscores, starting with a letter',
    ignoreFocusOut: true,
  });
  if (!packageName) { return; }
  try {
    const bytes = await vscode.workspace.fs.readFile(fileUri);
    const content = Buffer.from(bytes).toString('utf8');
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Generating Go code from ${path.basename(fileUri.fsPath)}…` },
      () => state.helper.call<{ code: string }>('codegen.go', {
        files: [{ name: path.basename(fileUri.fsPath), content }],
        packageName,
      }, 120000),
    );
    const doc = await vscode.workspace.openTextDocument({ language: 'go', content: result.code });
    await vscode.window.showTextDocument(doc);
    void vscode.window.showInformationMessage(
      `Generated Go package "${packageName}" from ${path.basename(fileUri.fsPath)}. Save it into your module to use it.`);
  } catch (err) {
    await showError('generating Go code', err);
  }
}
