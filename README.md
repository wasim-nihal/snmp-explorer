# SNMP Explorer — MIB Browser & Manager

Browse MIBs, query live SNMP agents, receive traps, and develop against
SNMP without leaving VS Code. SNMP Explorer pairs a native VS Code UI with
a small Go sidecar (`snmp-helper`, built on the
[snmp4go](https://github.com/wasim-nihal/snmp4go) library) that speaks
SNMPv1, SNMPv2c and SNMPv3 (USM auth/privacy) over UDP or TCP.

> **Publisher note:** `package.json` uses the placeholder publisher id
> `wasim-nihal`. Before publishing, change it to your own Marketplace
> publisher id (see [PUBLISHING.md](PUBLISHING.md)).

## Features

### MIB Browser
- Tree of built-in standard objects (system, interfaces, ip, tcp, udp,
  host, ifXTable, standard traps) — available immediately, no files needed.
- Auto-discovers `**/*.mib` in your workspace; load individual files or a
  whole folder of vendor MIBs. Loaded definitions override built-ins.
- Search (name/OID/description) with reveal-in-tree, and a live tree filter.
- Object details panel: OID, syntax, access, module, description,
  enumerations, index — with one-click GET / WALK / SET / Watch / Table.
- Right-click any object: GET, GETNEXT, WALK, SET, Table View, Watch,
  Copy OID/Name. Scalars get their `.0` instance automatically; table
  columns prompt for a row index.

### Agents & operations
- Agent profiles (host, port, UDP/TCP, v1/v2c/v3, USM auth SHA/MD5 family,
  privacy DES/AES family, context name, timeout, retries) with a
  one-click connection test.
- **Secrets only ever live in VS Code SecretStorage** — communities and
  passphrases are never written to settings, workspace files, logs, or
  generated CLI commands.
- GET / GETNEXT / GETBULK / WALK / SET with type-aware SET input and an
  enumeration picker when the MIB defines one (e.g. `ifAdminStatus`).
  SET always asks for modal confirmation before writing to a device.
- Results as a filterable table with name resolution and enum annotation
  (`1 (up)`), export to JSON/CSV, and **Copy as net-snmp CLI**
  (`snmpget`/`snmpwalk`/`snmpbulkwalk`/`snmpset`) with secrets replaced by
  `$SNMP_COMMUNITY` / `$SNMP_AUTH_PASS` / `$SNMP_PRIV_PASS` placeholders.

### Differentiators
- **Live Watch** — poll any object on an interval and watch it as a card
  with current value, min/avg/max and an inline sparkline trend.
- **Table View** — a walked table is reconstructed into a real grid:
  index suffixes become rows, column objects become columns (multi-arc
  indexes like IP addresses handled), with filter + CSV/JSON export.
- **Agent Simulator** — serve the loaded MIB scalars from a mock agent on
  a local UDP port, with editable values, so you can develop and test
  manager code without hardware. Point an agent profile at
  `127.0.0.1:<port>` and query it like a real device.
- **History & snapshot diff** — every request is recorded with its
  varbinds; replay it, or diff two walks to see exactly what was
  added / removed / changed on a device between two moments.

### Traps
- Start/stop a trap listener (default UDP 1162; 162 often needs
  elevation), live trap list with decoded trap names and varbinds,
  detail view with JSON export, optional notifications, status-bar
  indicator while listening.

### MIB authoring
- Syntax highlighting, snippets, hover (OID/syntax/description/enums),
  go-to-definition for imported symbols across workspace MIBs, document
  outline, object-name completion, and diagnostics from the MIB compiler
  (parse errors + unresolved imported symbols in Problems).
- **Generate Go code from a MIB** (right-click a `.mib` file) via the
  helper's mib2go-style generator.

## Screenshots

<!-- TODO before publishing: add real screenshots/GIFs here. -->
_Screenshots to be added before Marketplace publication. The views they
will show:_

1. **MIB Browser** (activity bar) — the OID tree with the system and
   interfaces groups expanded, search/filter/load icons in the title bar.
2. **Agents** — profiles with the active agent highlighted; right-click
   for Test Connection / Edit / Delete.
3. **Results table** — a WALK of `ifTable` with resolved names, enum
   annotation, CLI equivalent, and export buttons.
4. **Table View** — `ifTable` reconstructed as rows × columns.
5. **Watch** — polling cards with sparklines for `ifInOctets.1` and
   `sysUpTime.0`.
6. **Traps** — received `linkDown`/`linkUp` traps with decoded varbinds.
7. **Simulator** — editable scalar values served by the mock agent.

## Getting started

1. Install the extension. Release builds bundle the `snmp-helper` binary
   for your platform under `bin/<platform>-<arch>/`.
2. Open the **SNMP Explorer** activity-bar icon. The MIB Browser already
   shows the built-in tree; workspace `*.mib` files load automatically.
3. In **Agents**, click **+** to add a device (or start the simulator:
   Command Palette → `SNMP: Start Agent Simulator…`, then add an agent
   for `127.0.0.1` on the simulator port with community `public`).
4. Right-click `sysDescr` in the MIB Browser → **GET…**, or run
   `SNMP: WALK…` from the Command Palette and enter `system` or
   `1.3.6.1.2.1.1`.

### Building the helper (from source)

The extension needs the Go sidecar. From a source checkout:

```sh
cd helper
./build.sh        # or: go build -o ../bin/<platform>-<arch>/snmp-helper .
```

Then reload VS Code, or point the `snmpExplorer.helperPath` setting at
the binary. `SNMP: Check Helper Status` verifies the sidecar responds.
If the binary is missing, operations fail with a message naming the
exact paths that were searched — nothing hangs.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `snmpExplorer.helperPath` | _(bundled)_ | Override helper binary location |
| `snmpExplorer.autoLoadWorkspaceMibs` | `true` | Load `**/*.mib` on activation |
| `snmpExplorer.defaultPort` | `161` | New-profile port |
| `snmpExplorer.defaultTimeoutMs` | `3000` | New-profile timeout |
| `snmpExplorer.defaultRetries` | `1` | New-profile retries |
| `snmpExplorer.walkMaxVarbinds` | `10000` | WALK/table truncation limit |
| `snmpExplorer.trapPort` | `1162` | Trap listener port |
| `snmpExplorer.trapNetwork` | `udp` | Trap transport |
| `snmpExplorer.trapNotify` | `true` | Notify on trap arrival |
| `snmpExplorer.simulatorPort` | `1161` | Simulator UDP port |
| `snmpExplorer.simulatorCommunity` | `public` | Simulator community |
| `snmpExplorer.watchDefaultIntervalSeconds` | `5` | Watch poll interval |

## Security notes

- Communities and SNMPv3 passphrases are stored **only** in VS Code
  SecretStorage (OS keychain-backed), collected with password inputs,
  sent only to the local helper process over stdio, and never logged.
- Generated net-snmp CLI commands contain environment-variable
  placeholders instead of secrets.
- Prefer SNMPv3 authPriv for real devices; v1/v2c communities are
  cleartext on the wire. The simulator and trap listener bind local
  ports — treat the simulator community as a test credential, not a
  production one.
- SET is destructive by nature: the extension requires explicit modal
  confirmation, and SET entries in History are never replayed.

## Limitations

- The helper binary must be present for anything beyond browsing the
  built-in tree and editing MIBs (release VSIXes bundle it per platform;
  source checkouts build it — see above).
- The built-in tree is a curated subset of the standard MIBs with short
  original descriptions; load full MIB files for complete definitions.
- The simulator serves scalar instances (plus the system group); it is a
  development mock, not a full agent — tables, RowStatus creation and
  trap generation are roadmap items.
- Watch polling runs while VS Code is open; series are in-memory
  (the watch list itself is persisted).
- Trap listener on port 162 may require elevated privileges depending on
  OS; 1162 is the default for that reason.
- History keeps the last 100 requests (max 5,000 varbinds each) in
  VS Code global state.

## Development

```sh
npm install
npm run compile   # tsc, strict
npm test          # headless unit tests (node:test) for src/core logic
npm run icon      # regenerate images/icon.png
npx vsce package  # build a .vsix
```

Pure logic (OID arithmetic, tree building, table reconstruction, CLI
generation, snapshot diff, sparklines, validation) lives in `src/core/`
with no `vscode` import, so it is unit-tested headlessly.

## License

MIT © Syed Wasim Nihal. See [LICENSE](LICENSE).
