import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { config, state } from './state';

export class HelperError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
    this.name = 'HelperError';
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

type NotificationHandler = (params: unknown) => void;

/**
 * JSON-RPC 2.0 client for the Go `snmp-helper` sidecar over stdio
 * (newline-delimited). Lazily spawns the binary, restarts it after a
 * crash (bounded), and surfaces a clear, actionable error when the
 * binary is missing. Secrets travel only inside request payloads to the
 * local helper process and are never logged.
 */
export class HelperClient {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private notificationHandlers = new Map<string, NotificationHandler[]>();
  private restartCount = 0;
  private disposed = false;
  private starting: Promise<void> | undefined;

  constructor(private readonly extensionPath: string) {}

  /** Candidate binary locations, most specific first. */
  candidatePaths(): string[] {
    const exe = process.platform === 'win32' ? 'snmp-helper.exe' : 'snmp-helper';
    const configured = config().get<string>('helperPath', '').trim();
    const candidates: string[] = [];
    if (configured) { candidates.push(configured); }
    candidates.push(
      path.join(this.extensionPath, 'bin', `${process.platform}-${process.arch}`, exe),
      path.join(this.extensionPath, 'bin', process.platform, exe),
      path.join(this.extensionPath, 'bin', exe),
    );
    return candidates;
  }

  findBinary(): string | undefined {
    return this.candidatePaths().find((p) => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    });
  }

  isRunning(): boolean { return !!this.proc && !this.proc.killed; }

  onNotification(method: string, handler: NotificationHandler): vscode.Disposable {
    const list = this.notificationHandlers.get(method) ?? [];
    list.push(handler);
    this.notificationHandlers.set(method, list);
    return new vscode.Disposable(() => {
      const l = this.notificationHandlers.get(method);
      if (l) { this.notificationHandlers.set(method, l.filter((h) => h !== handler)); }
    });
  }

  private missingBinaryError(): HelperError {
    const looked = this.candidatePaths().join('\n  ');
    return new HelperError(
      'SNMP helper binary (snmp-helper) was not found. ' +
      'Build it from the helper/ directory (see README: "Building the helper"), ' +
      'or set "snmpExplorer.helperPath" to an existing binary.\nLooked in:\n  ' + looked,
    );
  }

  private async ensureStarted(): Promise<void> {
    if (this.isRunning()) { return; }
    if (this.starting) { return this.starting; }
    this.starting = (async () => {
      const binary = this.findBinary();
      if (!binary) { throw this.missingBinaryError(); }
      state.output.appendLine(`[helper] starting ${binary}`);
      const proc = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = proc;
      this.buffer = '';
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => this.onData(chunk));
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        // Helper stderr is diagnostics only; it must never contain secrets.
        state.output.append(`[helper:stderr] ${chunk}`);
      });
      proc.on('error', (err) => {
        state.output.appendLine(`[helper] spawn error: ${err.message}`);
        this.failAllPending(new HelperError(`Failed to start SNMP helper: ${err.message}`));
        if (this.proc === proc) { this.proc = undefined; }
      });
      proc.on('exit', (code, signal) => {
        state.output.appendLine(`[helper] exited (code=${code} signal=${signal})`);
        if (this.proc === proc) { this.proc = undefined; }
        this.failAllPending(new HelperError(
          `SNMP helper exited unexpectedly (code=${code}). It will be restarted on the next request.`,
        ));
        if (!this.disposed && this.restartCount < 5) {
          this.restartCount++;
        }
      });
      // Give spawn errors a tick to surface before first write.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!this.isRunning()) {
        throw new HelperError('SNMP helper failed to start; see the "SNMP Explorer" output channel.');
      }
      this.restartCount = 0;
    })();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) { continue; }
      let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
      try { msg = JSON.parse(line); } catch {
        state.output.appendLine(`[helper] ignoring non-JSON line: ${line.slice(0, 200)}`);
        continue;
      }
      if (msg.method && msg.id === undefined) {
        for (const h of this.notificationHandlers.get(msg.method) ?? []) {
          try { h(msg.params); } catch (e) {
            state.output.appendLine(`[helper] notification handler error: ${String(e)}`);
          }
        }
        continue;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) { continue; }
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new HelperError(msg.error.message ?? 'Helper error', msg.error.code));
        } else {
          p.resolve(msg.result);
        }
      }
    }
  }

  async call<T>(method: string, params: unknown, timeoutMs = 60000): Promise<T> {
    await this.ensureStarted();
    const proc = this.proc;
    if (!proc) { throw this.missingBinaryError(); }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n';
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HelperError(`Helper request "${method}" timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        timer,
        resolve: (v) => resolve(v as T),
        reject,
      });
      proc.stdin.write(payload, (err) => {
        if (err) {
          const p = this.pending.get(id);
          if (p) { clearTimeout(p.timer); this.pending.delete(id); }
          reject(new HelperError(`Failed to write to SNMP helper: ${err.message}`));
        }
      });
    });
  }

  async ping(): Promise<{ version: string; protocols: string[] }> {
    return this.call('ping', {}, 10000);
  }

  async restart(): Promise<void> {
    this.stopProcess();
    await this.ensureStarted();
  }

  private stopProcess(): void {
    if (this.proc) {
      const proc = this.proc;
      this.proc = undefined;
      this.failAllPending(new HelperError('SNMP helper was restarted'));
      try { proc.stdin.end(); } catch { /* already closed */ }
      try { proc.kill(); } catch { /* already dead */ }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopProcess();
  }
}

/** Show a helper/operation error to the user (never includes secrets). */
export async function showError(context: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  state.output.appendLine(`[error] ${context}: ${message}`);
  const choice = await vscode.window.showErrorMessage(`SNMP Explorer: ${context}: ${message}`, 'Show Output');
  if (choice === 'Show Output') { state.output.show(); }
}
