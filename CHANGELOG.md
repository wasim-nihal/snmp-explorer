# Changelog

All notable changes to **SNMP Explorer — MIB Browser & Manager** are
documented here. Format follows [Keep a Changelog](https://keepachangelog.com);
versioning follows [Semantic Versioning](https://semver.org).

## [Unreleased]

### Planned
- Simulator tables + trap generation from the simulator.
- Persisted watch series and threshold alerts.
- MIB dependency graph / import resolution assist.

## [0.1.0] — initial release

### Added
- MIB Browser tree with built-in standard objects, workspace MIB
  auto-discovery, file/folder loading, search with reveal, tree filter,
  and an object details panel.
- Agent profiles for SNMPv1/v2c/v3 over UDP/TCP; communities and
  passphrases stored only in VS Code SecretStorage; connection test.
- GET / GETNEXT / GETBULK / WALK / SET (type-aware, enum picker, modal
  confirmation) with results tables, name resolution, enum annotation,
  JSON/CSV export, and copy-as-net-snmp-CLI with secret placeholders.
- Live Watch list with per-object polling intervals and sparklines.
- Table View reconstructing walked tables into row/column grids.
- Agent Simulator serving loaded MIB scalars with editable values.
- Request History with replay and two-snapshot diff.
- Trap listener with decoded names/varbinds, notifications, JSON export.
- MIB language support: TextMate grammar, snippets, hover,
  go-to-definition across workspace MIBs, outline, completion,
  compiler diagnostics (errors + unresolved symbols).
- Generate Go code from a MIB via the helper's code generator.
- Go sidecar helper (`snmp-helper`) over JSON-RPC/stdio with crash
  restart and actionable missing-binary errors.
