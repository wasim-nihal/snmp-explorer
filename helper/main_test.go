package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// rpcClient drives a server over pipes, matching responses by id and
// collecting pushed notifications.
type rpcClient struct {
	t      *testing.T
	w      io.Writer
	mu     sync.Mutex
	nextID int
	byID   map[int]chan map[string]any
	notes  []map[string]any
	noteCh chan map[string]any
}

func newRPCClient(t *testing.T) (*rpcClient, func()) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	srv := newServer(outW)
	done := make(chan struct{})
	go func() {
		srv.serve(inR)
		close(done)
	}()
	c := &rpcClient{t: t, w: inW, byID: map[int]chan map[string]any{},
		noteCh: make(chan map[string]any, 16)}
	go func() {
		scanner := bufio.NewScanner(outR)
		scanner.Buffer(make([]byte, 64<<10), 16<<20)
		for scanner.Scan() {
			var msg map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
				continue
			}
			if method, ok := msg["method"].(string); ok && msg["id"] == nil {
				_ = method
				c.mu.Lock()
				c.notes = append(c.notes, msg)
				c.mu.Unlock()
				c.noteCh <- msg
				continue
			}
			if idf, ok := msg["id"].(float64); ok {
				c.mu.Lock()
				ch := c.byID[int(idf)]
				c.mu.Unlock()
				if ch != nil {
					ch <- msg
				}
			}
		}
	}()
	return c, func() {
		inW.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("server did not shut down on EOF")
		}
	}
}

func (c *rpcClient) call(method string, params any) map[string]any {
	c.t.Helper()
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	ch := make(chan map[string]any, 1)
	c.byID[id] = ch
	c.mu.Unlock()
	req, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id, "method": method, "params": params,
	})
	if _, err := fmt.Fprintf(c.w, "%s\n", req); err != nil {
		c.t.Fatalf("write %s: %v", method, err)
	}
	select {
	case resp := <-ch:
		return resp
	case <-time.After(15 * time.Second):
		c.t.Fatalf("timeout waiting for %s response", method)
		return nil
	}
}

func (c *rpcClient) result(method string, params any) map[string]any {
	c.t.Helper()
	resp := c.call(method, params)
	if e, ok := resp["error"]; ok {
		c.t.Fatalf("%s returned error: %v", method, e)
	}
	res, _ := resp["result"].(map[string]any)
	if res == nil {
		c.t.Fatalf("%s: missing result in %v", method, resp)
	}
	return res
}

func TestPingAndUnknownMethod(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	res := c.result("ping", map[string]any{})
	if res["version"] == "" || res["version"] == nil {
		t.Fatalf("ping missing version: %v", res)
	}
	protos, _ := res["protocols"].([]any)
	if len(protos) != 3 {
		t.Fatalf("ping protocols = %v", protos)
	}
	resp := c.call("no.such.method", map[string]any{})
	e, _ := resp["error"].(map[string]any)
	if e == nil || e["code"] != float64(codeMethodNotFound) {
		t.Fatalf("unknown method response = %v", resp)
	}
}

func TestBadInputDoesNotCrash(t *testing.T) {
	srv := newServer(io.Discard)
	for _, line := range []string{
		"not json at all",
		`{"jsonrpc":"2.0","id":1}`,
		`{"jsonrpc":"2.0","id":"x","method":"ping","params":[1,2]}`,
		`{"jsonrpc":"2.0","method":"ping"}`, // notification: no reply
		``,
		`{"jsonrpc":"2.0","id":2,"method":"mib.resolve","params":{"query":""}}`,
		`{"jsonrpc":"2.0","id":3,"method":"snmp.request","params":{"target":{},"op":"get","oids":["1.3.6.1"]}}`,
	} {
		srv.handleLine([]byte(line)) // must not panic
	}
	// Still alive afterwards.
	res, rerr := srv.dispatch(context.Background(), "ping", nil)
	if rerr != nil || res == nil {
		t.Fatalf("ping after bad input: %v %v", res, rerr)
	}
}

func TestBuiltinResolveFormat(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	cases := []struct{ query, oid, name string }{
		{"sysDescr.0", "1.3.6.1.2.1.1.1.0", "sysDescr.0"},
		{"system", "1.3.6.1.2.1.1", "system"},
		{"ifInOctets.3", "1.3.6.1.2.1.2.2.1.10.3", "ifInOctets.3"},
		{"1.3.6.1.4.1.99999", "1.3.6.1.4.1.99999", "enterprises.99999"},
		{".1.3.6.1.2.1.1.5.0", "1.3.6.1.2.1.1.5.0", "sysName.0"},
	}
	for _, tc := range cases {
		res := c.result("mib.resolve", map[string]any{"query": tc.query})
		if res["oid"] != tc.oid || res["name"] != tc.name {
			t.Errorf("resolve %q = %v, want oid=%s name=%s", tc.query, res, tc.oid, tc.name)
		}
	}
	res := c.result("mib.format", map[string]any{"oid": "1.3.6.1.2.1.1.3.0"})
	if res["name"] != "sysUpTime.0" {
		t.Errorf("format = %v", res)
	}
	resp := c.call("mib.resolve", map[string]any{"query": "noSuchThing.0"})
	if resp["error"] == nil {
		t.Errorf("resolve unknown should error: %v", resp)
	}
}

const exampleMIBPath = "../../../../go-snmp-agent-and-manager-library/files/snmp4go/mib/testdata/EXAMPLE-MIB.mib"

func loadExampleMIB(t *testing.T, c *rpcClient) map[string]any {
	t.Helper()
	content, err := os.ReadFile(exampleMIBPath)
	if err != nil {
		t.Skipf("EXAMPLE-MIB not available at %s: %v", exampleMIBPath, err)
	}
	return c.result("mib.load", map[string]any{
		"files": []map[string]any{{"name": "EXAMPLE-MIB.mib", "content": string(content)}},
	})
}

func TestMibLoadExample(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	res := loadExampleMIB(t, c)
	if errs, _ := res["errors"].([]any); len(errs) != 0 {
		t.Fatalf("load errors: %v", errs)
	}
	modules, _ := res["modules"].([]any)
	byName := map[string]map[string]any{}
	for _, m := range modules {
		mod := m.(map[string]any)
		byName[mod["name"].(string)] = mod
	}
	// Built-ins are present alongside the loaded module.
	for _, want := range []string{"SNMPv2-SMI", "SNMPv2-MIB", "IF-MIB", "EXAMPLE-MIB"} {
		if byName[want] == nil {
			t.Errorf("module %s missing from %v", want, keys(byName))
		}
	}
	objects := map[string]map[string]any{}
	for _, o := range byName["EXAMPLE-MIB"]["objects"].([]any) {
		obj := o.(map[string]any)
		objects[obj["name"].(string)] = obj
	}
	checks := []struct{ name, oid, kind string }{
		{"exampleMIB", "1.3.6.1.4.1.99999", "identity"},
		{"exampleObjects", "1.3.6.1.4.1.99999.1", "node"},
		{"exampleDeviceName", "1.3.6.1.4.1.99999.1.1", "scalar"},
		{"exampleSensorTable", "1.3.6.1.4.1.99999.1.5", "table"},
		{"exampleSensorEntry", "1.3.6.1.4.1.99999.1.5.1", "entry"},
		{"exampleSensorDescr", "1.3.6.1.4.1.99999.1.5.1.2", "column"},
		{"exampleOverheatNotification", "1.3.6.1.4.1.99999.2.1", "notification"},
	}
	for _, ch := range checks {
		obj := objects[ch.name]
		if obj == nil {
			t.Errorf("object %s missing", ch.name)
			continue
		}
		if obj["oid"] != ch.oid || obj["kind"] != ch.kind {
			t.Errorf("%s = oid %v kind %v, want %s/%s", ch.name, obj["oid"], obj["kind"], ch.oid, ch.kind)
		}
	}
	// Enums from a textual convention and inline enum.
	state := objects["exampleDeviceState"]
	if enums, _ := state["enums"].([]any); len(enums) != 4 {
		t.Errorf("exampleDeviceState enums = %v", state["enums"])
	}
	entry := objects["exampleSensorEntry"]
	if idx, _ := entry["index"].([]any); len(idx) != 1 || idx[0] != "exampleSensorIndex" {
		t.Errorf("entry index = %v", entry["index"])
	}
	// Resolve/format now know loaded names.
	res2 := c.result("mib.resolve", map[string]any{"query": "exampleDeviceName.0"})
	if res2["oid"] != "1.3.6.1.4.1.99999.1.1.0" {
		t.Errorf("resolve loaded = %v", res2)
	}
	res3 := c.result("mib.format", map[string]any{"oid": "1.3.6.1.4.1.99999.1.3.0"})
	if res3["name"] != "examplePacketCount.0" {
		t.Errorf("format loaded = %v", res3)
	}
	// A broken file is reported, not fatal.
	res4 := c.result("mib.load", map[string]any{
		"files": []map[string]any{{"name": "BROKEN.mib", "content": "this is not a mib"}},
	})
	if errs, _ := res4["errors"].([]any); len(errs) != 1 {
		t.Errorf("broken mib errors = %v", res4["errors"])
	}
}

func TestCodegenGo(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	content, err := os.ReadFile(exampleMIBPath)
	if err != nil {
		t.Skipf("EXAMPLE-MIB not available: %v", err)
	}
	res := c.result("codegen.go", map[string]any{
		"files":       []map[string]any{{"name": "EXAMPLE-MIB.mib", "content": string(content)}},
		"packageName": "examplemib",
	})
	code, _ := res["code"].(string)
	for _, want := range []string{"package examplemib", "ExampleDeviceName", "github.com/wasim-nihal/snmp4go"} {
		if !strings.Contains(code, want) {
			t.Errorf("generated code missing %q:\n%s", want, code)
		}
	}
	resp := c.call("codegen.go", map[string]any{"files": []any{}, "packageName": "x"})
	if resp["error"] == nil {
		t.Errorf("codegen with no files should error")
	}
}

func TestConcurrentRequests(t *testing.T) {
	c, stop := newRPCClient(t)
	defer stop()
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			res := c.result("mib.resolve", map[string]any{"query": "sysName.0"})
			if res["oid"] != "1.3.6.1.2.1.1.5.0" {
				t.Errorf("concurrent resolve %d = %v", i, res)
			}
		}(i)
	}
	wg.Wait()
}

func keys(m map[string]map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
