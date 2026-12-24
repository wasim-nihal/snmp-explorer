/** Shared types mirroring CONTRACT.md (helper JSON-RPC). No vscode import: unit-testable. */

export type MibKind =
  | 'scalar' | 'table' | 'entry' | 'column' | 'notification'
  | 'node' | 'group' | 'compliance' | 'identity';

export interface MibEnum { name: string; value: number; }

export interface MibObject {
  name: string;
  oid: string;
  kind: MibKind;
  syntax?: string;
  access?: string;
  status?: string;
  description?: string;
  index?: string[];
  enums?: MibEnum[];
  parentOid?: string;
  module?: string;
}

export interface Varbind {
  oid: string;
  name?: string;
  type: string;
  value: string;
  rawValue?: string;
}

export type SnmpVersion = 'v1' | 'v2c' | 'v3';
export type Network = 'udp' | 'tcp';

export interface SnmpUser {
  name: string;
  authProtocol?: string;      // none|md5|sha|sha224|sha256|sha384|sha512
  authPassphrase?: string;
  privProtocol?: string;      // none|des|aes128|aes192|aes256
  privPassphrase?: string;
}

export interface Target {
  host: string;
  port: number;
  network: Network;
  version: SnmpVersion;
  community?: string;
  user?: SnmpUser;
  contextName?: string;
  timeoutMs: number;
  retries: number;
}

/** Agent profile as persisted in globalState. NEVER contains secrets. */
export interface AgentProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  network: Network;
  version: SnmpVersion;
  username?: string;
  authProtocol?: string;
  privProtocol?: string;
  contextName?: string;
  timeoutMs: number;
  retries: number;
}

/** Secrets, persisted ONLY in VS Code SecretStorage. */
export interface AgentSecrets {
  community?: string;
  authPassphrase?: string;
  privPassphrase?: string;
}

export interface TrapRecord {
  id: string;
  source: string;
  version: string;
  trapOid: string;
  trapName?: string;
  varbinds: Varbind[];
  timestamp: string;
}

export interface HistoryEntry {
  id: string;
  timestamp: string;
  op: string;               // get|getnext|getbulk|walk|set|table
  agentId?: string;
  agentName: string;
  host: string;
  oid: string;
  oidName?: string;
  varbinds: Varbind[];
  truncated?: boolean;
  error?: string;
}

export interface WatchItem {
  id: string;
  oid: string;
  name: string;
  agentId?: string;
  intervalSec: number;
  paused: boolean;
}
