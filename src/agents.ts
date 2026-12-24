import * as vscode from 'vscode';
import { AgentProfile, AgentSecrets, Target, Network, SnmpVersion } from './core/types';
import { validateHost, validatePassphrase, validatePort, validatePositiveInt } from './core/validate';
import { config, state } from './state';
import { newId } from './webviewUtil';

const PROFILES_KEY = 'snmpExplorer.agents';
const ACTIVE_KEY = 'snmpExplorer.activeAgentId';
const secretKey = (id: string): string => `snmpExplorer.agent.${id}.secrets`;

let ctx: vscode.ExtensionContext;

export function initAgents(context: vscode.ExtensionContext): void {
  ctx = context;
}

export function listAgents(): AgentProfile[] {
  return ctx.globalState.get<AgentProfile[]>(PROFILES_KEY, []);
}

export function getAgent(id: string | undefined): AgentProfile | undefined {
  if (!id) { return undefined; }
  return listAgents().find((a) => a.id === id);
}

export function activeAgent(): AgentProfile | undefined {
  return getAgent(ctx.globalState.get<string>(ACTIVE_KEY)) ?? listAgents()[0];
}

export async function setActiveAgent(id: string): Promise<void> {
  await ctx.globalState.update(ACTIVE_KEY, id);
  agentsProvider.refresh();
}

async function saveProfiles(profiles: AgentProfile[]): Promise<void> {
  await ctx.globalState.update(PROFILES_KEY, profiles);
  agentsProvider.refresh();
}

export async function getSecrets(id: string): Promise<AgentSecrets> {
  const raw = await ctx.secrets.get(secretKey(id));
  if (!raw) { return {}; }
  try { return JSON.parse(raw) as AgentSecrets; } catch { return {}; }
}

async function storeSecrets(id: string, secrets: AgentSecrets): Promise<void> {
  await ctx.secrets.store(secretKey(id), JSON.stringify(secrets));
}

/** Build a helper Target, merging secrets from SecretStorage at call time. */
export async function targetFor(agent: AgentProfile): Promise<Target> {
  const secrets = await getSecrets(agent.id);
  const target: Target = {
    host: agent.host,
    port: agent.port,
    network: agent.network,
    version: agent.version,
    contextName: agent.contextName || undefined,
    timeoutMs: agent.timeoutMs,
    retries: agent.retries,
  };
  if (agent.version === 'v3') {
    target.user = {
      name: agent.username ?? '',
      authProtocol: agent.authProtocol ?? 'none',
      authPassphrase: secrets.authPassphrase,
      privProtocol: agent.privProtocol ?? 'none',
      privPassphrase: secrets.privPassphrase,
    };
  } else {
    target.community = secrets.community ?? 'public';
  }
  return target;
}

export class AgentTreeItem extends vscode.TreeItem {
  constructor(public readonly agent: AgentProfile, isActive: boolean) {
    super(agent.name, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'agent';
    this.description = `${agent.host}:${agent.port} ${agent.version}${agent.network === 'tcp' ? ' tcp' : ''}`;
    this.tooltip = new vscode.MarkdownString(
      `**${agent.name}**\n\n- Host: \`${agent.host}:${agent.port}\` (${agent.network})\n` +
      `- Version: ${agent.version}` +
      (agent.version === 'v3' ? `\n- User: ${agent.username ?? ''} (auth ${agent.authProtocol ?? 'none'}, priv ${agent.privProtocol ?? 'none'})` : '') +
      `\n- Timeout: ${agent.timeoutMs} ms, retries: ${agent.retries}` +
      (isActive ? '\n\n_Active agent_' : ''),
    );
    this.iconPath = new vscode.ThemeIcon(isActive ? 'server-environment' : 'server');
    this.command = { command: 'snmpExplorer.selectAgent', title: 'Select Agent', arguments: [this] };
  }
}

class AgentsProvider implements vscode.TreeDataProvider<AgentTreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void { this.emitter.fire(); }
  getTreeItem(item: AgentTreeItem): vscode.TreeItem { return item; }
  getChildren(): AgentTreeItem[] {
    const active = activeAgent();
    return listAgents().map((a) => new AgentTreeItem(a, a.id === active?.id));
  }
}

export const agentsProvider = new AgentsProvider();

async function pick<T extends string>(title: string, items: Array<{ label: T; description?: string }>, current?: T): Promise<T | undefined> {
  const picked = await vscode.window.showQuickPick(
    items.map((i) => ({ ...i, description: (i.description ?? '') + (i.label === current ? ' (current)' : '') })),
    { title, ignoreFocusOut: true },
  );
  return picked?.label;
}

async function input(opts: vscode.InputBoxOptions): Promise<string | undefined> {
  return vscode.window.showInputBox({ ignoreFocusOut: true, ...opts });
}

/**
 * Interactive add/edit flow. Secrets are collected with password inputs
 * and written ONLY to SecretStorage; the profile in globalState never
 * contains a community string or passphrase.
 */
export async function addOrEditAgent(existing?: AgentProfile): Promise<AgentProfile | undefined> {
  const name = await input({ title: 'Agent name', value: existing?.name ?? '', prompt: 'Display name, e.g. core-router-1',
    validateInput: (v) => v.trim() ? undefined : 'Name is required' });
  if (name === undefined) { return undefined; }
  const host = await input({ title: 'Host', value: existing?.host ?? '', prompt: 'Hostname or IP address',
    validateInput: validateHost });
  if (host === undefined) { return undefined; }
  const portStr = await input({ title: 'Port', value: String(existing?.port ?? config().get<number>('defaultPort', 161)),
    validateInput: (v) => validatePort(v) });
  if (portStr === undefined) { return undefined; }
  const network = await pick<Network>('Transport', [
    { label: 'udp', description: 'Standard SNMP transport' },
    { label: 'tcp', description: 'SNMP over TCP' },
  ], existing?.network ?? 'udp');
  if (!network) { return undefined; }
  const version = await pick<SnmpVersion>('SNMP version', [
    { label: 'v2c', description: 'Community-based' },
    { label: 'v3', description: 'USM authentication/privacy (recommended)' },
    { label: 'v1', description: 'Legacy community-based' },
  ], existing?.version ?? 'v2c');
  if (!version) { return undefined; }

  const secrets: AgentSecrets = existing ? await getSecrets(existing.id) : {};
  let username: string | undefined;
  let authProtocol: string | undefined;
  let privProtocol: string | undefined;
  let contextName: string | undefined;

  if (version === 'v3') {
    username = await input({ title: 'SNMPv3 username', value: existing?.username ?? '',
      validateInput: (v) => v.trim() ? undefined : 'Username is required' });
    if (username === undefined) { return undefined; }
    authProtocol = await pick('Authentication protocol', [
      { label: 'none' }, { label: 'md5' }, { label: 'sha' }, { label: 'sha224' },
      { label: 'sha256' }, { label: 'sha384' }, { label: 'sha512' },
    ], existing?.authProtocol ?? 'sha256');
    if (!authProtocol) { return undefined; }
    if (authProtocol !== 'none') {
      const authPass = await input({ title: 'Auth passphrase (stored in SecretStorage)',
        password: true, prompt: existing ? 'Leave empty to keep the stored passphrase' : undefined,
        validateInput: (v) => (!v && existing) ? undefined : validatePassphrase(v, 'Auth passphrase') });
      if (authPass === undefined) { return undefined; }
      if (authPass) { secrets.authPassphrase = authPass; }
      privProtocol = await pick('Privacy protocol', [
        { label: 'none' }, { label: 'des' }, { label: 'aes128' }, { label: 'aes192' }, { label: 'aes256' },
      ], existing?.privProtocol ?? 'aes128');
      if (!privProtocol) { return undefined; }
      if (privProtocol !== 'none') {
        const privPass = await input({ title: 'Privacy passphrase (stored in SecretStorage)',
          password: true, prompt: existing ? 'Leave empty to keep the stored passphrase' : undefined,
          validateInput: (v) => (!v && existing) ? undefined : validatePassphrase(v, 'Privacy passphrase') });
        if (privPass === undefined) { return undefined; }
        if (privPass) { secrets.privPassphrase = privPass; }
      }
    } else {
      privProtocol = 'none';
    }
    contextName = await input({ title: 'Context name (optional)', value: existing?.contextName ?? '' });
    if (contextName === undefined) { return undefined; }
  } else {
    const community = await input({ title: 'Community string (stored in SecretStorage)', password: true,
      prompt: existing ? 'Leave empty to keep the stored community' : 'e.g. public',
      validateInput: (v) => (!v && existing) || v.trim() ? undefined : 'Community is required' });
    if (community === undefined) { return undefined; }
    if (community) { secrets.community = community; }
  }

  const timeoutStr = await input({ title: 'Timeout (ms)',
    value: String(existing?.timeoutMs ?? config().get<number>('defaultTimeoutMs', 3000)),
    validateInput: (v) => validatePositiveInt(v, 'Timeout', 120000) });
  if (timeoutStr === undefined) { return undefined; }
  const retriesStr = await input({ title: 'Retries',
    value: String(existing?.retries ?? config().get<number>('defaultRetries', 1)),
    validateInput: (v) => validatePositiveInt(v, 'Retries', 10) });
  if (retriesStr === undefined) { return undefined; }

  const profile: AgentProfile = {
    id: existing?.id ?? newId(),
    name: name.trim(),
    host: host.trim(),
    port: Number(portStr),
    network,
    version,
    username: username?.trim() || undefined,
    authProtocol,
    privProtocol,
    contextName: contextName?.trim() || undefined,
    timeoutMs: Number(timeoutStr),
    retries: Number(retriesStr),
  };
  const profiles = listAgents();
  const idx = profiles.findIndex((a) => a.id === profile.id);
  if (idx >= 0) { profiles[idx] = profile; } else { profiles.push(profile); }
  await saveProfiles(profiles);
  await storeSecrets(profile.id, secrets);
  await setActiveAgent(profile.id);
  return profile;
}

export async function deleteAgent(agent: AgentProfile): Promise<void> {
  const confirm = await vscode.window.showWarningMessage(
    `Delete agent "${agent.name}" and its stored secrets?`, { modal: true }, 'Delete');
  if (confirm !== 'Delete') { return; }
  await saveProfiles(listAgents().filter((a) => a.id !== agent.id));
  await ctx.secrets.delete(secretKey(agent.id));
  if (ctx.globalState.get<string>(ACTIVE_KEY) === agent.id) {
    await ctx.globalState.update(ACTIVE_KEY, listAgents()[0]?.id);
    agentsProvider.refresh();
  }
}

/** Ensure there is an agent to talk to; offer to create one if not. */
export async function requireAgent(preferredId?: string): Promise<AgentProfile | undefined> {
  const preferred = getAgent(preferredId) ?? activeAgent();
  if (preferred) { return preferred; }
  const choice = await vscode.window.showInformationMessage(
    'No SNMP agent profile yet. Add one to run requests.', 'Add Agent');
  if (choice === 'Add Agent') { return addOrEditAgent(); }
  return undefined;
}

/** Test connectivity with a GET of sysDescr.0 + sysUpTime.0. */
export async function testAgent(agent: AgentProfile): Promise<boolean> {
  const target = await targetFor(agent);
  const result = await state.helper.call<{ varbinds: Array<{ oid: string; value: string }>; errorStatus?: string }>(
    'snmp.request',
    { target, op: 'get', oids: ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0'] },
    target.timeoutMs * (target.retries + 1) + 10000,
  );
  if (result.errorStatus) {
    throw new Error(`Agent returned error status: ${result.errorStatus}`);
  }
  const descr = result.varbinds.find((v) => v.oid === '1.3.6.1.2.1.1.1.0')?.value ?? '(no sysDescr)';
  void vscode.window.showInformationMessage(`${agent.name}: reachable — ${descr.slice(0, 120)}`);
  return true;
}
