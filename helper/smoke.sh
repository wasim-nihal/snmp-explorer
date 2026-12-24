#!/usr/bin/env bash
# Smoke test: build the helper, start it, and exercise ping, MIB
# resolve, the simulator, GET/SET/WALK and trap listen/stop over
# stdio JSON-RPC (TCP localhost, so it also works where UDP is blocked).
# Requires python3. The Go test suite (go test ./...) covers more.
set -euo pipefail
cd "$(dirname "$0")"

GO="${GO:-go}"
BIN="$(mktemp -d)/snmp-helper"
CGO_ENABLED=0 "$GO" build -trimpath -ldflags "-s -w" -o "$BIN" .
echo "built $BIN ($(stat -c%s "$BIN" 2>/dev/null || stat -f%z "$BIN") bytes)"

BIN="$BIN" python3 - <<'PY'
import json, os, subprocess, sys

p = subprocess.Popen([os.environ["BIN"]], stdin=subprocess.PIPE,
                     stdout=subprocess.PIPE, text=True)
seq = 0
def call(method, params=None):
    global seq
    seq += 1
    p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": seq,
                              "method": method, "params": params or {}}) + "\n")
    p.stdin.flush()
    while True:
        msg = json.loads(p.stdout.readline())
        if msg.get("id") == seq:
            break
        print("notification:", msg)
    if "error" in msg:
        sys.exit(f"FAIL {method}: {msg['error']}")
    print(f"ok {method}")
    return msg["result"]

ping = call("ping")
assert ping["protocols"] == ["v1", "v2c", "v3"], ping
assert call("mib.resolve", {"query": "sysDescr.0"})["oid"] == "1.3.6.1.2.1.1.1.0"
assert call("mib.format", {"oid": "1.3.6.1.2.1.1.5.0"})["name"] == "sysName.0"

sim = call("simulator.start", {"port": 0, "network": "tcp", "community": "public",
    "objects": [{"oid": "1.3.6.1.4.1.99999.1.1", "type": "Integer32",
                 "value": "42", "access": "read-write"}]})
target = {"host": "127.0.0.1", "port": sim["port"], "network": "tcp",
          "version": "v2c", "community": "public", "timeoutMs": 2000, "retries": 0}

vbs = call("snmp.request", {"target": target, "op": "get",
    "oids": ["sysDescr.0", "1.3.6.1.4.1.99999.1.1.0"]})["varbinds"]
assert vbs[1]["value"] == "42", vbs
call("snmp.request", {"target": target, "op": "set", "varbinds": [
    {"oid": "1.3.6.1.4.1.99999.1.1.0", "type": "Integer32", "value": "7"}]})
vbs = call("snmp.request", {"target": target, "op": "get",
    "oids": ["1.3.6.1.4.1.99999.1.1.0"]})["varbinds"]
assert vbs[0]["value"] == "7", vbs
walk = call("snmp.walk", {"target": target, "rootOid": "system", "bulk": True})
assert len(walk["varbinds"]) >= 7 and not walk["truncated"], walk

v3 = dict(target, version="v3", user={"name": "alice", "authProtocol": "SHA256",
    "authPassphrase": "auth-password", "privProtocol": "AES128",
    "privPassphrase": "priv-password"})
vbs = call("snmp.request", {"target": v3, "op": "get",
    "oids": ["sysUpTime.0"]})["varbinds"]
assert vbs[0]["type"] == "TimeTicks", vbs

assert call("trap.listen", {"port": 0, "network": "tcp"})["listening"]
assert call("trap.stop")["stopped"]
assert call("simulator.stop")["stopped"]
p.stdin.close()
assert p.wait(timeout=5) == 0
print("SMOKE OK")
PY
