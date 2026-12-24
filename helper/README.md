# snmp-helper

Go sidecar for the **SNMP Explorer** VS Code extension, built on
[snmp4go](../../../../go-snmp-agent-and-manager-library/files/snmp4go), an
independent Go SNMP manager/agent library (module
`github.com/wasim-nihal/snmp4go`, wired in via a `replace` directive in
`go.mod`). The extension spawns one helper process and talks to it over
stdio; all SNMP, MIB parsing, simulation and code generation happen here.

## Protocol

Newline-delimited **JSON-RPC 2.0** over stdio:

- One JSON object per line on stdin (requests) and stdout (responses and
  pushed notifications). Stdout carries protocol only; diagnostics go to
  stderr.
- Requests are handled concurrently (goroutine per request, mutex-guarded
  stdout), so **responses may arrive out of order** — match them by `id`.
  `id` may be a number or a string and is echoed verbatim. Requests
  without an `id` are notifications and get no response.
- Errors are JSON-RPC errors `{code, message, data?}`:
  `-32700` parse error, `-32600` invalid request, `-32601` unknown
  method, `-32602` invalid params, `-32603` internal error,
  `-32000` SNMP/transport failure, `-32001` unknown MIB name/OID.
  Malformed input never crashes the helper.
- Every SNMP operation is time-bounded (per-attempt `timeoutMs` plus an
  overall budget; walks cap at 2 minutes), so a dead agent cannot hang
  the extension.

### Methods

| Method | Params | Result |
| --- | --- | --- |
| `ping` | `{}` | `{version, protocols:["v1","v2c","v3"], name, methods}` |
| `mib.load` | `{files:[{name,content}]}` | `{modules:[{name,objects:[MibObject]}], unresolved:[string], errors:[{file,message}]}` |
| `mib.resolve` | `{query}` | `{oid, name}` — query may be a name, `name.suffix`, or numeric OID (leading dot optional) |
| `mib.format` | `{oid}` | `{name}` — longest known name + numeric suffix |
| `snmp.request` | `{target, op:"get\|getnext\|getbulk\|set", oids, maxRepetitions?, varbinds?}` | `{varbinds:[Varbind], errorStatus?, errorStatusCode?, errorIndex?}` |
| `snmp.walk` | `{target, rootOid, bulk, maxVarbinds?}` | `{varbinds:[Varbind], truncated}` |
| `trap.listen` | `{port, network, users?}` | `{listening:true, port}`; pushes `trap.received` notifications |
| `trap.stop` | `{}` | `{stopped:true}` |
| `simulator.start` | `{port, network, community, objects:[{oid,type,value,access}]}` | `{running:true, port, network, community, v3User}` |
| `simulator.stop` | `{}` | `{stopped:true}` |
| `codegen.go` | `{files:[{name,content}], packageName}` | `{code}` — Go managed-object code for the first file |

Shapes:

- `MibObject`: `{name, oid, kind, syntax, access, status, description,
  index:[names], enums:[{name,value}], parentOid}` where `kind` is one of
  `scalar|table|entry|column|notification|node|group|compliance|identity`.
  Type/SEQUENCE definitions (no OID) are omitted.
- `Target`: `{host, port=161, network:"udp"|"tcp", version:"v1"|"v2c"|"v3",
  community="public", user?:{name,authProtocol,authPassphrase,
  privProtocol,privPassphrase}, contextName?, timeoutMs=2000, retries=1}`.
  `retries: 0` disables retries. Auth protocols: `MD5`, `SHA1`/`SHA`,
  `SHA224`, `SHA256`, `SHA384`, `SHA512`, `none`. Privacy: `DES`, `AES`/
  `AES128`, `AES192`, `AES256`, `none` (case/dash-insensitive).
- `Varbind`: `{oid, name?, type, value, rawValue?}` — `value` is always a
  string; `name` is the MIB-formatted OID when known; `rawValue` carries
  hex for octet strings/opaque and the formatted name for OID values.
  SET/simulator input varbinds are `{oid, type, value}` with `value` a
  string (JSON numbers are also accepted) and `type` one of `Integer32`,
  `OctetString`, `ObjectIdentifier`, `IpAddress`, `Counter32`, `Gauge32`,
  `TimeTicks`, `Counter64`, `Opaque` (hex), `Null`.
- `trap.received` notification params: `{source, version, trapOid,
  trapName?, varbinds, timestamp (RFC 3339), pduType, userName?}`.

Behaviour notes:

- **Built-in MIBs**: SMI roots (`iso`…`enterprises`, `snmpTraps`), the
  SNMPv2-MIB system group + standard traps, and IF-MIB `ifTable`/`ifXTable`
  basics are always known to `mib.load`/`resolve`/`format`, even with no
  files loaded. Loading a module with the same name as a built-in (or a
  previously loaded module) replaces it.
- **Agent error-status** (e.g. SET on a read-only object) is returned as a
  result with `errorStatus` (string) + `errorStatusCode` (number) +
  `errorIndex`, not as a JSON-RPC error. Transport failures (timeout,
  auth failure, unreachable) are JSON-RPC errors (`-32000`).
- **Walk**: `bulk:true` uses GETBULK (falls back to GETNEXT for v1);
  `maxVarbinds` defaults to 10000 (cap 100000) and `truncated` reports
  whether more data existed.
- **Trap listener**: one at a time; a new `trap.listen` replaces the old.
  `port: 0` picks a free port (returned in the result). UDP uses
  snmp4go's notification receiver; TCP accepts BER-framed notifications
  and acknowledges informs. v3 traps are decoded against the built-in
  `alice` user plus any `users` supplied.
- **Simulator**: a mock agent serving the given scalar objects (object or
  instance OIDs both accepted, e.g. `sysName` or `sysName.0`; default
  access read-write) plus the system group and standard framework MIBs.
  System-group objects in the list override the defaults. Community
  access is read-write; the v3 test user is always available:
  `alice` / SHA-256 `auth-password` / AES-128 `priv-password`
  (also returned as `v3User`). One simulator at a time; starting again
  replaces it. `port: 0` picks a free port.
- On stdin EOF the helper finishes in-flight requests, stops the trap
  listener and simulator, and exits 0.

## Build

Requires Go (module targets Go 1.27) and the snmp4go checkout at the
relative path in `go.mod`'s `replace` directive.

```sh
./build.sh              # all platforms -> ../bin/<platform>/snmp-helper(.exe)
./build.sh linux-x64    # just one
.\build.ps1             # Windows equivalent
make build              # host platform -> ../bin/snmp-helper
make test vet smoke
```

| VS Code platform | GOOS/GOARCH | Output |
| --- | --- | --- |
| `linux-x64` | linux/amd64 | `../bin/linux-x64/snmp-helper` |
| `linux-arm64` | linux/arm64 | `../bin/linux-arm64/snmp-helper` |
| `darwin-x64` | darwin/amd64 | `../bin/darwin-x64/snmp-helper` |
| `darwin-arm64` | darwin/arm64 | `../bin/darwin-arm64/snmp-helper` |
| `win32-x64` | windows/amd64 | `../bin/win32-x64/snmp-helper.exe` |

All builds use `CGO_ENABLED=0 -trimpath -ldflags "-s -w"` (static,
~4.8–5.3 MB per platform at time of writing).

## Tests

```sh
go vet ./...
go test ./...     # unit + end-to-end (TCP localhost)
./smoke.sh        # builds the binary and drives it over stdio (needs python3)
```

Unit tests cover JSON-RPC dispatch, bad-input robustness, built-in
resolve/format, `mib.load` of snmp4go's `EXAMPLE-MIB` (kinds, enums,
index, unresolved/error reporting), `codegen.go`, and concurrent
requests. End-to-end tests run the helper against its own simulator
(GET/GETNEXT/GETBULK/SET, bulk + plain walk with truncation, v1, v2c,
v3 authPriv incl. wrong-passphrase failure), against a directly
constructed snmp4go agent fixture, receive a real trap over TCP
(`trap.received` push), and verify unreachable targets time out.

## Layout

- `main.go` — JSON-RPC server, dispatch, lifecycle
- `mib.go` — `mib.load/resolve/format`, `codegen.go`, module state
- `builtin.go` — built-in standard objects
- `snmp.go` — target parsing, `snmp.request`, `snmp.walk`
- `trap.go` — `trap.listen/stop`, `trap.received` pushes (UDP + TCP)
- `simulator.go` — `simulator.start/stop` mock agent
- `values.go` — value/varbind conversion, protocol-name parsing
- `main_test.go`, `e2e_test.go`, `smoke.sh`, `build.sh`, `build.ps1`, `Makefile`
