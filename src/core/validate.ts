/** Input validation shared by UI flows. Pure logic. */
import { isValidOid } from './oid';

export function validateHost(host: string): string | undefined {
  const h = host.trim();
  if (!h) { return 'Host is required'; }
  if (/\s/.test(h)) { return 'Host must not contain spaces'; }
  if (/^[a-z]+:\/\//i.test(h)) { return 'Enter a hostname or IP address, not a URL'; }
  // Hostname, IPv4, or bracketed/bare IPv6.
  if (/^[A-Za-z0-9._-]+$/.test(h)) { return undefined; }
  if (/^\[?[0-9A-Fa-f:]+\]?$/.test(h) && h.includes(':')) { return undefined; }
  return 'Enter a valid hostname or IP address';
}

export function validatePort(s: string, opts: { privilegedOk?: boolean } = {}): string | undefined {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) { return 'Port must be an integer between 1 and 65535'; }
  if (n < 1024 && !opts.privilegedOk) {
    // Not an error on all platforms, but warn via caller if desired.
    return undefined;
  }
  return undefined;
}

export function validateOidInput(s: string): string | undefined {
  const v = s.trim();
  if (!v) { return 'OID or object name is required'; }
  if (/^\.?\d/.test(v) && !isValidOid(v)) { return 'Not a valid numeric OID'; }
  if (!/^[A-Za-z][A-Za-z0-9_-]*(\.\d+)*$/.test(v) && !isValidOid(v)) {
    return 'Enter a numeric OID or an object name (optionally with .index suffix)';
  }
  return undefined;
}

export function validatePositiveInt(s: string, label: string, max = 3600): string | undefined {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > max) { return `${label} must be an integer between 1 and ${max}`; }
  return undefined;
}

export function validatePassphrase(s: string, label: string): string | undefined {
  if (s.length < 8) { return `${label} must be at least 8 characters (SNMPv3 USM requirement)`; }
  return undefined;
}

/** Map a MIB SYNTAX to the helper SET type name. */
export function syntaxToSetType(syntax: string | undefined): string {
  const s = (syntax ?? '').toLowerCase();
  if (s.includes('ipaddress')) { return 'ipAddress'; }
  if (s.includes('object identifier') || s === 'oid') { return 'oid'; }
  if (s.includes('counter64')) { return 'counter64'; }
  if (s.includes('counter')) { return 'counter32'; }
  if (s.includes('gauge') || s.includes('unsigned')) { return 'gauge32'; }
  if (s.includes('timeticks')) { return 'timeTicks'; }
  if (s.includes('integer') || s.includes('truthvalue') || s.includes('rowstatus')) { return 'integer'; }
  return 'octetString';
}

export function validateSetValue(type: string, value: string): string | undefined {
  const v = value.trim();
  switch (type) {
    case 'integer':
      return /^-?\d+$/.test(v) ? undefined : 'Enter an integer';
    case 'counter32': case 'gauge32': case 'timeTicks': case 'counter64':
      return /^\d+$/.test(v) ? undefined : 'Enter a non-negative integer';
    case 'ipAddress':
      return /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every((p) => Number(p) <= 255)
        ? undefined : 'Enter an IPv4 address';
    case 'oid':
      return isValidOid(v) ? undefined : 'Enter a valid numeric OID';
    default:
      return undefined;
  }
}
