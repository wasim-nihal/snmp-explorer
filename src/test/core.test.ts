import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { compareOid, isUnder, isValidOid, oidSuffix, resolveOidName, splitNameSuffix } from '../core/oid';
import { buildTree, filterTree, flattenTree, findNode } from '../core/tree';
import { inferColumns, reconstructTable, tableToCsv } from '../core/table';
import { snmpGetCli, snmpSetCli, snmpWalkCli, varbindsToCsv } from '../core/cli';
import { diffSnapshots } from '../core/diff';
import { numericValue, seriesStats, sparklinePoints } from '../core/sparkline';
import { syntaxToSetType, validateHost, validatePort, validateSetValue } from '../core/validate';
import { builtinObjects } from '../core/builtinMib';
import { AgentProfile, MibObject, Varbind } from '../core/types';

const vb = (oid: string, value: string, type = 'integer', name?: string): Varbind => ({ oid, value, type, name });

test('OID compare is numeric per arc', () => {
  assert.ok(compareOid('1.3.6.1.2.1.2.2.1.9', '1.3.6.1.2.1.2.2.1.10') < 0);
  assert.equal(compareOid('1.3.6', '1.3.6'), 0);
  assert.ok(compareOid('1.3.6', '1.3.6.1') < 0);
  assert.ok(isUnder('1.3.6.1.2', '1.3.6'));
  assert.ok(!isUnder('1.3.60', '1.3.6'));
  assert.equal(oidSuffix('1.3.6.1.2.1.2.2.1.2.3', '1.3.6.1.2.1.2.2.1.2'), '3');
  assert.equal(oidSuffix('1.3.6', '1.3.6.1'), undefined);
  assert.ok(isValidOid('1.3.6.1'));
  assert.ok(!isValidOid('3.1'));
  assert.ok(!isValidOid('1.40'));
  assert.ok(!isValidOid('1.3.x'));
});

test('name resolution uses longest prefix + suffix', () => {
  const byOid = new Map(builtinObjects().map((o) => [o.oid, o]));
  assert.equal(resolveOidName('1.3.6.1.2.1.2.2.1.2.3', byOid), 'ifDescr.3');
  assert.equal(resolveOidName('1.3.6.1.2.1.1.1.0', byOid), 'sysDescr.0');
  assert.equal(resolveOidName('9.9.9', byOid), '9.9.9');
  assert.deepEqual(splitNameSuffix('ifDescr.3'), { name: 'ifDescr', suffix: '3' });
  assert.deepEqual(splitNameSuffix('sysDescr'), { name: 'sysDescr', suffix: '' });
});

test('tree building synthesises ancestors and sorts children', () => {
  const objs: MibObject[] = [
    { name: 'b', oid: '1.3.6.1.10', kind: 'scalar' },
    { name: 'a', oid: '1.3.6.1.9', kind: 'scalar' },
    { name: 'deep', oid: '1.3.6.1.9.1.1', kind: 'column' },
  ];
  const roots = buildTree(objs);
  const flat = flattenTree(roots);
  assert.ok(findNode(roots, '1.3.6.1'));
  assert.ok(findNode(roots, '1.3.6.1.9.1')); // synthesised
  const names = flat.filter((n) => !n.synthetic).map((n) => n.object.name);
  assert.deepEqual(names, ['a', 'deep', 'b']); // 9 before 10 numerically
  // Later duplicate overrides earlier (loaded MIB over built-in).
  const overridden = buildTree([
    { name: 'old', oid: '1.3.6.1.1', kind: 'node' },
    { name: 'new', oid: '1.3.6.1.1', kind: 'scalar' },
  ]);
  assert.equal(findNode(overridden, '1.3.6.1.1')?.object.name, 'new');
});

test('tree filter keeps matches and ancestors only', () => {
  const roots = buildTree(builtinObjects());
  const filtered = filterTree(roots, 'ifDescr');
  const names = flattenTree(filtered).map((n) => n.object.name);
  assert.ok(names.includes('ifDescr'));
  assert.ok(names.includes('ifTable'));
  assert.ok(!names.includes('sysDescr'));
  assert.equal(filterTree(roots, ''), roots);
});

test('table reconstruction groups by index suffix incl. multi-arc indexes', () => {
  const cols = [
    { oid: '1.3.6.1.2.1.2.2.1.1', name: 'ifIndex' },
    { oid: '1.3.6.1.2.1.2.2.1.2', name: 'ifDescr' },
    { oid: '1.3.6.1.2.1.2.2.1.8', name: 'ifOperStatus' },
  ];
  const walk = [
    vb('1.3.6.1.2.1.2.2.1.1.1', '1'), vb('1.3.6.1.2.1.2.2.1.2.1', 'eth0', 'octetString'),
    vb('1.3.6.1.2.1.2.2.1.8.1', '1'),
    vb('1.3.6.1.2.1.2.2.1.1.2', '2'), vb('1.3.6.1.2.1.2.2.1.2.2', 'lo, "loop"', 'octetString'),
    vb('1.3.6.1.2.1.1.1.0', 'outside', 'octetString'),
  ];
  const table = reconstructTable(walk, cols);
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0].index, '1');
  assert.equal(table.rows[0].cells.get(cols[1].oid)?.value, 'eth0');
  assert.equal(table.leftover.length, 1);
  const csv = tableToCsv(table);
  assert.ok(csv.startsWith('index,ifIndex,ifDescr,ifOperStatus\n'));
  assert.ok(csv.includes('"lo, ""loop"""'));

  // IP-address index (4 arcs).
  const ipCols = [{ oid: '1.3.6.1.2.1.4.20.1.2', name: 'ipAdEntIfIndex' }];
  const ipTable = reconstructTable([vb('1.3.6.1.2.1.4.20.1.2.192.168.1.1', '2')], ipCols);
  assert.equal(ipTable.rows[0].index, '192.168.1.1');
});

test('inferColumns from entry-rooted walk', () => {
  const walk = [
    vb('1.3.6.1.2.1.2.2.1.2.1', 'eth0', 'octetString', 'ifDescr.1'),
    vb('1.3.6.1.2.1.2.2.1.8.1', '1', 'integer', 'ifOperStatus.1'),
  ];
  const cols = inferColumns(walk, '1.3.6.1.2.1.2.2.1');
  assert.deepEqual(cols.map((c) => c.name), ['ifDescr', 'ifOperStatus']);
});

const agent: AgentProfile = {
  id: 'a1', name: 'router', host: '192.168.1.1', port: 161, network: 'udp',
  version: 'v2c', timeoutMs: 2000, retries: 1,
};

test('CLI generation never embeds secrets', () => {
  const get = snmpGetCli(agent, ['1.3.6.1.2.1.1.1.0']);
  assert.ok(get.startsWith('snmpget -v2c -c "$SNMP_COMMUNITY"'));
  assert.ok(get.includes('192.168.1.1:161 1.3.6.1.2.1.1.1.0'));
  const walk = snmpWalkCli(agent, '1.3.6.1.2.1.2.2', true);
  assert.ok(walk.startsWith('snmpbulkwalk'));
  const v1walk = snmpWalkCli({ ...agent, version: 'v1' }, '1.3.6.1', true);
  assert.ok(v1walk.startsWith('snmpwalk'));
  const set = snmpSetCli(agent, [{ oid: '1.3.6.1.2.1.1.5.0', type: 'octetString', value: 'core router' }]);
  assert.ok(set.includes("1.3.6.1.2.1.1.5.0 s 'core router'"));
  const v3: AgentProfile = { ...agent, version: 'v3', username: 'monitor', authProtocol: 'sha256', privProtocol: 'aes128' };
  const v3cli = snmpGetCli(v3, ['1.3.6.1.2.1.1.3.0']);
  assert.ok(v3cli.includes('-v3 -u monitor -l authPriv -a SHA256 -A "$SNMP_AUTH_PASS" -x AES -X "$SNMP_PRIV_PASS"'));
});

test('snapshot diff classifies added/removed/changed', () => {
  const before = [vb('1.1', 'a', 'octetString'), vb('1.2', '1'), vb('1.3', 'x', 'octetString')];
  const after = [vb('1.1', 'a', 'octetString'), vb('1.2', '2'), vb('1.4', 'new', 'octetString')];
  const d = diffSnapshots(before, after);
  assert.deepEqual([d.added, d.removed, d.changed, d.unchanged], [1, 1, 1, 1]);
  assert.equal(d.entries.find((e) => e.oid === '1.2')?.kind, 'changed');
});

test('sparkline + stats', () => {
  assert.equal(sparklinePoints([]), '');
  assert.ok(sparklinePoints([5]).includes(','));
  const pts = sparklinePoints([0, 10], 100, 40, 0);
  assert.equal(pts, '0.0,40.0 100.0,0.0');
  // Flat series must not divide by zero.
  assert.ok(sparklinePoints([7, 7, 7]).split(' ').length === 3);
  assert.deepEqual(seriesStats([1, 2, 3]), { min: 1, max: 3, avg: 2, last: 3, count: 3 });
  assert.equal(numericValue('12345'), 12345);
  assert.equal(numericValue('up(1)'), undefined);
});

test('validation + syntax mapping', () => {
  assert.equal(validateHost('router.example.com'), undefined);
  assert.equal(validateHost('::1'), undefined);
  assert.ok(validateHost('http://x'));
  assert.ok(validateHost('has space'));
  assert.ok(validatePort('70000'));
  assert.equal(validatePort('161'), undefined);
  assert.equal(syntaxToSetType('INTEGER'), 'integer');
  assert.equal(syntaxToSetType('IpAddress'), 'ipAddress');
  assert.equal(syntaxToSetType('DisplayString'), 'octetString');
  assert.ok(validateSetValue('ipAddress', '999.1.1.1'));
  assert.equal(validateSetValue('integer', '-3'), undefined);
  assert.ok(varbindsToCsv([vb('1.1', 'a,b', 'octetString', 'x')]).includes('"a,b"'));
});

test('built-in MIB is internally consistent', () => {
  const objs = builtinObjects();
  const oids = new Set(objs.map((o) => o.oid));
  assert.equal(oids.size, objs.length, 'duplicate built-in OID');
  for (const o of objs) { assert.ok(isValidOid(o.oid), o.oid); }
  assert.ok(objs.some((o) => o.name === 'sysDescr' && o.oid === '1.3.6.1.2.1.1.1'));
  assert.ok(objs.find((o) => o.name === 'ifOperStatus')?.enums?.some((e) => e.name === 'up' && e.value === 1));
});
