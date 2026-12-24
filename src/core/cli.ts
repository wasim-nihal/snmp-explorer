/** net-snmp CLI equivalent generation. Pure logic. Secrets are NEVER embedded:
 *  passphrases/communities become environment-variable placeholders. */
import { AgentProfile, Varbind } from './types';

function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) { return s; }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function targetArgs(agent: AgentProfile): string[] {
  const args: string[] = [];
  const host = agent.network === 'tcp' ? `tcp:${agent.host}:${agent.port}` : `${agent.host}:${agent.port}`;
  if (agent.version === 'v3') {
    args.push('-v3', '-u', shellQuote(agent.username ?? '<user>'));
    const auth = (agent.authProtocol ?? 'none').toLowerCase();
    const priv = (agent.privProtocol ?? 'none').toLowerCase();
    if (auth !== 'none') {
      args.push('-l', priv !== 'none' ? 'authPriv' : 'authNoPriv');
      args.push('-a', auth.toUpperCase(), '-A', '"$SNMP_AUTH_PASS"');
      if (priv !== 'none') {
        args.push('-x', priv.toUpperCase().replace('AES128', 'AES'), '-X', '"$SNMP_PRIV_PASS"');
      }
    } else {
      args.push('-l', 'noAuthNoPriv');
    }
    if (agent.contextName) { args.push('-n', shellQuote(agent.contextName)); }
  } else {
    args.push(agent.version === 'v1' ? '-v1' : '-v2c', '-c', '"$SNMP_COMMUNITY"');
  }
  args.push('-t', String(Math.max(1, Math.round(agent.timeoutMs / 1000))), '-r', String(agent.retries));
  args.push(shellQuote(host));
  return args;
}

export function snmpGetCli(agent: AgentProfile, oids: string[]): string {
  return ['snmpget', ...targetArgs(agent), ...oids.map(shellQuote)].join(' ');
}

export function snmpGetNextCli(agent: AgentProfile, oids: string[]): string {
  return ['snmpgetnext', ...targetArgs(agent), ...oids.map(shellQuote)].join(' ');
}

export function snmpWalkCli(agent: AgentProfile, rootOid: string, bulk = false): string {
  const tool = bulk && agent.version !== 'v1' ? 'snmpbulkwalk' : 'snmpwalk';
  return [tool, ...targetArgs(agent), shellQuote(rootOid)].join(' ');
}

const SET_TYPE_LETTER: Record<string, string> = {
  integer: 'i', integer32: 'i', unsigned32: 'u', gauge32: 'u', counter32: 'u',
  counter64: 'U', timeticks: 't', octetstring: 's', string: 's',
  ipaddress: 'a', oid: 'o', objectidentifier: 'o', hexstring: 'x', decimalstring: 'd',
};

export function setTypeLetter(type: string): string {
  return SET_TYPE_LETTER[type.toLowerCase().replace(/[\s_-]/g, '')] ?? 's';
}

export function snmpSetCli(agent: AgentProfile, varbinds: Array<{ oid: string; type: string; value: string }>): string {
  const parts = ['snmpset', ...targetArgs(agent)];
  for (const vb of varbinds) {
    parts.push(shellQuote(vb.oid), setTypeLetter(vb.type), shellQuote(vb.value));
  }
  return parts.join(' ');
}

export function varbindsToCsv(varbinds: Varbind[]): string {
  const esc = (s: string): string => /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  const lines = ['oid,name,type,value'];
  for (const vb of varbinds) {
    lines.push([vb.oid, vb.name ?? '', vb.type, vb.value].map(esc).join(','));
  }
  return lines.join('\n') + '\n';
}
