import * as vscode from 'vscode';
import * as path from 'path';
import { state } from './state';

const MIB_SELECTOR: vscode.DocumentSelector = [
  { language: 'mib', scheme: 'file' },
  { language: 'mib', scheme: 'untitled' },
];

const DEF_RE = /^([A-Za-z][A-Za-z0-9_-]*)\s+(OBJECT-TYPE|OBJECT\s+IDENTIFIER|MODULE-IDENTITY|NOTIFICATION-TYPE|OBJECT-GROUP|MODULE-COMPLIANCE|TEXTUAL-CONVENTION|TRAP-TYPE)\b/;

/** Hover: OID / name / syntax / description for MIB symbols and numeric OIDs. */
class MibHoverProvider implements vscode.HoverProvider {
  provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const oidRange = doc.getWordRangeAtPosition(pos, /\d+(?:\.\d+)+/);
    if (oidRange) {
      const oid = doc.getText(oidRange);
      const obj = state.objectForOid(oid);
      const md = new vscode.MarkdownString();
      md.appendMarkdown(`**${state.nameForOid(oid)}**\n\nOID: \`${oid}\``);
      if (obj?.description) { md.appendMarkdown(`\n\n${obj.description}`); }
      return new vscode.Hover(md, oidRange);
    }
    const wordRange = doc.getWordRangeAtPosition(pos, /[A-Za-z][A-Za-z0-9_-]*/);
    if (!wordRange) { return undefined; }
    const word = doc.getText(wordRange);
    const obj = state.byName.get(word);
    if (!obj) { return undefined; }
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${obj.name}** \`${obj.oid}\` (${obj.kind})\n\n`);
    if (obj.syntax) { md.appendMarkdown(`- Syntax: \`${obj.syntax}\`\n`); }
    if (obj.access) { md.appendMarkdown(`- Access: ${obj.access}\n`); }
    if (obj.module) { md.appendMarkdown(`- Module: ${obj.module}\n`); }
    if (obj.description) { md.appendMarkdown(`\n${obj.description}\n`); }
    if (obj.enums?.length) {
      md.appendMarkdown(`\nValues: ${obj.enums.map((e) => `${e.name}(${e.value})`).join(', ')}`);
    }
    return new vscode.Hover(md, wordRange);
  }
}

/**
 * Go-to-definition for MIB symbols: searches the current file first, then
 * other workspace MIB files (covers IMPORTS ... FROM <module> symbols).
 */
class MibDefinitionProvider implements vscode.DefinitionProvider {
  async provideDefinition(
    doc: vscode.TextDocument,
    pos: vscode.Position,
  ): Promise<vscode.Definition | undefined> {
    const wordRange = doc.getWordRangeAtPosition(pos, /[A-Za-z][A-Za-z0-9_-]*/);
    if (!wordRange) { return undefined; }
    const word = doc.getText(wordRange);
    const local = findDefinition(doc, word);
    if (local) { return local; }
    const uris = await vscode.workspace.findFiles('**/*.{mib,my}', '**/node_modules/**', 200);
    for (const uri of uris) {
      if (uri.toString() === doc.uri.toString()) { continue; }
      try {
        const other = await vscode.workspace.openTextDocument(uri);
        const hit = findDefinition(other, word);
        if (hit) { return hit; }
      } catch { /* unreadable file: skip */ }
    }
    return undefined;
  }
}

function findDefinition(doc: vscode.TextDocument, symbol: string): vscode.Location | undefined {
  for (let i = 0; i < doc.lineCount; i++) {
    const line = doc.lineAt(i).text;
    const m = DEF_RE.exec(line);
    if (m && m[1] === symbol) {
      return new vscode.Location(doc.uri, new vscode.Position(i, line.indexOf(symbol)));
    }
    // Textual conventions / type assignments: `Name ::= ...`
    const assign = /^([A-Za-z][A-Za-z0-9_-]*)\s*::=/.exec(line);
    if (assign && assign[1] === symbol) {
      return new vscode.Location(doc.uri, new vscode.Position(i, line.indexOf(symbol)));
    }
  }
  return undefined;
}

/** Outline: object definitions in the file. */
class MibSymbolProvider implements vscode.DocumentSymbolProvider {
  provideDocumentSymbols(doc: vscode.TextDocument): vscode.DocumentSymbol[] {
    const symbols: vscode.DocumentSymbol[] = [];
    for (let i = 0; i < doc.lineCount; i++) {
      const line = doc.lineAt(i);
      const m = DEF_RE.exec(line.text);
      if (m) {
        const kind = m[2].includes('NOTIFICATION') || m[2].includes('TRAP')
          ? vscode.SymbolKind.Event
          : m[2].includes('IDENTITY') || m[2].includes('GROUP') || m[2].includes('COMPLIANCE')
            ? vscode.SymbolKind.Namespace
            : vscode.SymbolKind.Variable;
        const range = new vscode.Range(i, 0, i, line.text.length);
        symbols.push(new vscode.DocumentSymbol(m[1], m[2].replace(/\s+/g, ' '), kind, range, range));
      }
    }
    return symbols;
  }
}

/** Completion: known object names (loaded + built-in). */
class MibCompletionProvider implements vscode.CompletionItemProvider {
  provideCompletionItems(): vscode.CompletionItem[] {
    return state.objects.map((o) => {
      const item = new vscode.CompletionItem(o.name, vscode.CompletionItemKind.Variable);
      item.detail = `${o.oid} (${o.kind})`;
      item.documentation = o.description
        ? new vscode.MarkdownString(o.description)
        : undefined;
      return item;
    });
  }
}

let diagTimer: NodeJS.Timeout | undefined;

/**
 * Diagnostics from mib.load: parse errors become errors, unresolved
 * imported symbols become warnings at their first mention. Debounced on
 * open/save; silently skipped when the helper binary is unavailable.
 */
export async function refreshDiagnostics(doc: vscode.TextDocument): Promise<void> {
  if (doc.languageId !== 'mib' || doc.uri.scheme !== 'file') { return; }
  if (!state.helper.findBinary()) { return; }
  try {
    const result = await state.helper.call<{
      modules: unknown[];
      unresolved: string[];
      errors: Array<{ file: string; message: string }>;
    }>('mib.load', { files: [{ name: path.basename(doc.uri.fsPath), content: doc.getText() }] }, 60000);
    const diags: vscode.Diagnostic[] = [];
    for (const err of result.errors ?? []) {
      const d = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1), err.message, vscode.DiagnosticSeverity.Error);
      d.source = 'SNMP Explorer';
      diags.push(d);
    }
    for (const symbol of result.unresolved ?? []) {
      // Only warn for symbols this file actually mentions (imports etc.).
      const text = doc.getText();
      const idx = text.search(new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`));
      if (idx < 0) { continue; }
      const pos = doc.positionAt(idx);
      const d = new vscode.Diagnostic(
        new vscode.Range(pos, pos.translate(0, symbol.length)),
        `Unresolved symbol "${symbol}" — load the MIB that defines it`,
        vscode.DiagnosticSeverity.Warning);
      d.source = 'SNMP Explorer';
      diags.push(d);
    }
    state.diagnostics.set(doc.uri, diags);
  } catch (err) {
    state.output.appendLine(`[mib] diagnostics failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function scheduleDiagnostics(doc: vscode.TextDocument): void {
  if (diagTimer) { clearTimeout(diagTimer); }
  diagTimer = setTimeout(() => { void refreshDiagnostics(doc); }, 600);
}

export function registerLanguageFeatures(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(MIB_SELECTOR, new MibHoverProvider()),
    vscode.languages.registerDefinitionProvider(MIB_SELECTOR, new MibDefinitionProvider()),
    vscode.languages.registerDocumentSymbolProvider(MIB_SELECTOR, new MibSymbolProvider()),
    vscode.languages.registerCompletionItemProvider(MIB_SELECTOR, new MibCompletionProvider()),
    vscode.workspace.onDidOpenTextDocument((doc) => scheduleDiagnostics(doc)),
    vscode.workspace.onDidSaveTextDocument((doc) => scheduleDiagnostics(doc)),
    vscode.workspace.onDidCloseTextDocument((doc) => state.diagnostics.delete(doc.uri)),
  );
  for (const doc of vscode.workspace.textDocuments) { scheduleDiagnostics(doc); }
}
