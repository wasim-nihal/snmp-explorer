package main

import (
	"context"
	"fmt"
	"net"
	"testing"
	"time"

	snmp "github.com/wasim-nihal/snmp4go"
)

// End-to-end tests over TCP localhost (the sandbox blocks UDP sendto;
// the same code paths serve UDP in production).

func target(port int, version string) map[string]any {
	return map[string]any{
		"host": "127.0.0.1", "port": port, "network": "tcp",
		"version": version, "community": "public",
		"timeoutMs": 2000, "retries": 0,
	}
}

func varbinds(t *testing.T, res map[string]any) []map[string]any {
	t.Helper()
	raw, _ := res["varbinds"].([]any)
	out := make([]map[string]any, 0, len(raw))
	for _, v := range raw {
		out = append(out, v.(map[string]any))
	}
	return out
}

func TestE2ESimulatorGetSetWalkV3(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	loadExampleMIB(t, c)

	sim := c.result("simulator.start", map[string]any{
		"port": 0, "network": "tcp", "community": "public",
		"objects": []map[string]any{
			{"oid": "exampleDeviceName.0", "type": "OctetString", "value": "router-1", "access": "read-write"},
			{"oid": "exampleDeviceState.0", "type": "Integer32", "value": "1", "access": "read-only"},
			{"oid": "examplePacketCount.0", "type": "Counter64", "value": "123456789", "access": "read-only"},
			{"oid": "sysLocation.0", "type": "OctetString", "value": "rack 7", "access": "read-write"},
		},
	})
	port := int(sim["port"].(float64))
	if port == 0 {
		t.Fatal("simulator did not report a port")
	}
	defer c.result("simulator.stop", map[string]any{})

	// GET v2c: system group + custom objects, names resolved via MIB.
	res := c.result("snmp.request", map[string]any{
		"target": target(port, "v2c"), "op": "get",
		"oids": []string{"sysDescr.0", "exampleDeviceName.0", "examplePacketCount.0", "sysLocation.0"},
	})
	vbs := varbinds(t, res)
	if len(vbs) != 4 {
		t.Fatalf("get varbinds = %v", vbs)
	}
	if vbs[1]["value"] != "router-1" || vbs[1]["name"] != "exampleDeviceName.0" {
		t.Errorf("device name vb = %v", vbs[1])
	}
	if vbs[2]["type"] != "Counter64" || vbs[2]["value"] != "123456789" {
		t.Errorf("counter vb = %v", vbs[2])
	}
	if vbs[3]["value"] != "rack 7" {
		t.Errorf("sysLocation vb = %v", vbs[3])
	}

	// GETNEXT + GETBULK.
	res = c.result("snmp.request", map[string]any{
		"target": target(port, "v2c"), "op": "getnext", "oids": []string{"system"},
	})
	if vbs := varbinds(t, res); len(vbs) != 1 || vbs[0]["name"] != "sysDescr.0" {
		t.Errorf("getnext = %v", vbs)
	}
	res = c.result("snmp.request", map[string]any{
		"target": target(port, "v2c"), "op": "getbulk",
		"oids": []string{"system"}, "maxRepetitions": 3,
	})
	if vbs := varbinds(t, res); len(vbs) != 3 {
		t.Errorf("getbulk = %v", vbs)
	}

	// SET then GET back.
	res = c.result("snmp.request", map[string]any{
		"target": target(port, "v2c"), "op": "set",
		"varbinds": []map[string]any{
			{"oid": "exampleDeviceName.0", "type": "OctetString", "value": "router-2"},
		},
	})
	if vbs := varbinds(t, res); len(vbs) != 1 || vbs[0]["value"] != "router-2" {
		t.Errorf("set = %v", vbs)
	}
	// SET a read-only object surfaces errorStatus as a result.
	res = c.result("snmp.request", map[string]any{
		"target": target(port, "v2c"), "op": "set",
		"varbinds": []map[string]any{
			{"oid": "exampleDeviceState.0", "type": "Integer32", "value": "2"},
		},
	})
	if res["errorStatus"] == nil || res["errorStatus"] == "noError" {
		t.Errorf("set read-only should carry errorStatus: %v", res)
	}

	// Walk (bulk and plain) + truncation.
	res = c.result("snmp.walk", map[string]any{
		"target": target(port, "v2c"), "rootOid": "system", "bulk": true,
	})
	if vbs := varbinds(t, res); len(vbs) < 7 || res["truncated"] != false {
		t.Errorf("bulk walk system = %d vbs truncated=%v", len(vbs), res["truncated"])
	}
	res = c.result("snmp.walk", map[string]any{
		"target": target(port, "v2c"), "rootOid": "1.3.6.1.2.1.1",
		"bulk": false, "maxVarbinds": 2,
	})
	if vbs := varbinds(t, res); len(vbs) != 2 || res["truncated"] != true {
		t.Errorf("truncated walk = %d vbs truncated=%v", len(vbs), res["truncated"])
	}

	// SNMPv1 get + walk (bulk falls back to getnext).
	res = c.result("snmp.request", map[string]any{
		"target": target(port, "v1"), "op": "get", "oids": []string{"sysName.0"},
	})
	if vbs := varbinds(t, res); len(vbs) != 1 {
		t.Errorf("v1 get = %v", vbs)
	}

	// SNMPv3 authPriv as alice.
	v3 := target(port, "v3")
	v3["user"] = map[string]any{
		"name": "alice", "authProtocol": "SHA256", "authPassphrase": "auth-password",
		"privProtocol": "AES128", "privPassphrase": "priv-password",
	}
	res = c.result("snmp.request", map[string]any{
		"target": v3, "op": "get", "oids": []string{"sysUpTime.0", "exampleDeviceName.0"},
	})
	if vbs := varbinds(t, res); len(vbs) != 2 || vbs[1]["value"] != "router-2" {
		t.Errorf("v3 get = %v", vbs)
	}
	// Wrong passphrase must error, not hang.
	bad := target(port, "v3")
	bad["timeoutMs"] = 500
	bad["user"] = map[string]any{
		"name": "alice", "authProtocol": "SHA256", "authPassphrase": "wrong-password",
		"privProtocol": "AES128", "privPassphrase": "priv-password",
	}
	resp := c.call("snmp.request", map[string]any{
		"target": bad, "op": "get", "oids": []string{"sysUpTime.0"},
	})
	if resp["error"] == nil {
		t.Errorf("v3 wrong passphrase should error: %v", resp)
	}
}

// TestE2EAgainstSnmp4goAgent exercises the helper against a directly
// constructed snmp4go agent (not the simulator) over TCP.
func TestE2EAgainstSnmp4goAgent(t *testing.T) {
	rw := snmp.ViewPolicy{Read: snmp.View{All: true}, Write: snmp.View{All: true}}
	agent, err := snmp.NewAgent(snmp.AgentConfig{
		Communities: []snmp.Community{{Name: "private-community", Policy: rw}},
		System:      snmp.SystemConfig{Descr: "fixture agent", Name: "fixture"},
	})
	if err != nil {
		t.Fatal(err)
	}
	agent.Register(snmp.Int32Scalar(snmp.MustOID("1.3.6.1.4.1.4242.1"), snmp.ReadWrite, 99))
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = agent.ServeListener(ctx, ln) }()
	port := ln.Addr().(*net.TCPAddr).Port

	c, stop := newRPCClient(t)
	defer stop()
	tgt := target(port, "v2c")
	tgt["community"] = "private-community"
	res := c.result("snmp.request", map[string]any{
		"target": tgt, "op": "get",
		"oids": []string{"sysDescr.0", "1.3.6.1.4.1.4242.1.0"},
	})
	vbs := varbinds(t, res)
	if len(vbs) != 2 || vbs[0]["value"] != "fixture agent" || vbs[1]["value"] != "99" {
		t.Fatalf("fixture get = %v", vbs)
	}
	res = c.result("snmp.walk", map[string]any{
		"target": tgt, "rootOid": "1.3.6.1.4.1.4242", "bulk": true,
	})
	if vbs := varbinds(t, res); len(vbs) != 1 || vbs[0]["value"] != "99" {
		t.Fatalf("fixture walk = %v", vbs)
	}
}

// TestE2ETrapListenerTCP sends a real trap (via snmp4go) to the
// helper's TCP trap listener and expects a trap.received push.
func TestE2ETrapListenerTCP(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	loadExampleMIB(t, c)
	res := c.result("trap.listen", map[string]any{"port": 0, "network": "tcp"})
	port := int(res["port"].(float64))
	defer c.result("trap.stop", map[string]any{})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client, err := snmp.Dial(ctx, snmp.Target{
		Network: "tcp", Address: fmt.Sprintf("127.0.0.1:%d", port),
		Version: snmp.Version2c, Community: "public",
		Timeout: 2 * time.Second, NoRetry: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	trapOID := snmp.MustOID("1.3.6.1.4.1.99999.2.1")
	err = client.SendTrap(ctx, 12345, trapOID,
		snmp.Varbind{OID: snmp.MustOID("1.3.6.1.4.1.99999.1.6.0"),
			Value: snmp.Integer32Value(87)})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case note := <-c.noteCh:
		if note["method"] != "trap.received" {
			t.Fatalf("notification method = %v", note["method"])
		}
		params := note["params"].(map[string]any)
		if params["trapOid"] != "1.3.6.1.4.1.99999.2.1" {
			t.Errorf("trapOid = %v", params["trapOid"])
		}
		if params["trapName"] != "exampleOverheatNotification" {
			t.Errorf("trapName = %v", params["trapName"])
		}
		if params["version"] != "v2c" || params["source"] == "" || params["timestamp"] == "" {
			t.Errorf("trap params = %v", params)
		}
		vbs := varbinds(t, params)
		found := false
		for _, vb := range vbs {
			if vb["name"] == "exampleOverheat.0" && vb["value"] == "87" {
				found = true
			}
		}
		if !found {
			t.Errorf("trap varbinds missing exampleOverheat.0=87: %v", vbs)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no trap.received notification")
	}
	// Stop is idempotent; restart on UDP binds (sendto is sandbox-blocked,
	// so only the bind/lifecycle is exercised here).
	c.result("trap.stop", map[string]any{})
	res = c.result("trap.listen", map[string]any{"port": 0, "network": "udp"})
	if res["listening"] != true {
		t.Errorf("udp trap listen = %v", res)
	}
	c.result("trap.stop", map[string]any{})
	c.result("trap.stop", map[string]any{})
}

// TestE2EUnreachableTargetTimesOut ensures a dead target errors within
// a bounded time instead of hanging the helper.
func TestE2EUnreachableTargetTimesOut(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	// Reserve then release a port so nothing listens there.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	tgt := target(port, "v2c")
	tgt["timeoutMs"] = 300
	start := time.Now()
	resp := c.call("snmp.request", map[string]any{
		"target": tgt, "op": "get", "oids": []string{"sysDescr.0"},
	})
	if resp["error"] == nil {
		t.Fatalf("unreachable target should error: %v", resp)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("unreachable target took %v", elapsed)
	}
	// Helper still responsive.
	c.result("ping", map[string]any{})
}
