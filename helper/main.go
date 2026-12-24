// Command snmp-helper is the Go sidecar for the SNMP Explorer VS Code
// extension. It speaks newline-delimited JSON-RPC 2.0 over stdio and is
// built on snmp4go, an independent Go SNMP manager/agent library.
//
// Protocol: one JSON object per line on stdin; one JSON object per line
// on stdout. Requests may be sent concurrently and are handled in
// parallel goroutines; responses may therefore arrive out of order and
// must be matched by id. The helper may also push JSON-RPC notifications
// (trap.received) at any time while a trap listener is running.
// Diagnostics, if any, go to stderr — stdout carries protocol only.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
)

const helperVersion = "0.1.0"

// maxLineBytes bounds a single JSON-RPC line (MIB file contents ride
// inside requests, so this is generous but finite).
const maxLineBytes = 64 << 20

// JSON-RPC 2.0 error codes plus application codes.
const (
	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
	codeInternal       = -32603
	codeSNMP           = -32000 // agent/transport failure
	codeNotFound       = -32001 // unknown MIB name / OID
)

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *rpcError) Error() string { return e.Message }

func errf(code int, format string, args ...any) *rpcError {
	return &rpcError{Code: code, Message: fmt.Sprintf(format, args...)}
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

// server holds all mutable helper state.
type server struct {
	outMu sync.Mutex
	out   io.Writer

	mibs *mibState

	lifeMu sync.Mutex // guards trap + simulator lifecycle
	trap   *trapListener
	sim    *simulator
}

func newServer(out io.Writer) *server {
	return &server{out: out, mibs: newMibState()}
}

func (s *server) writeJSON(v any) {
	data, err := json.Marshal(v)
	if err != nil {
		fmt.Fprintf(os.Stderr, "snmp-helper: marshal: %v\n", err)
		return
	}
	s.outMu.Lock()
	defer s.outMu.Unlock()
	_, _ = s.out.Write(append(data, '\n'))
}

func (s *server) notify(method string, params any) {
	s.writeJSON(rpcNotification{JSONRPC: "2.0", Method: method, Params: params})
}

// serve reads requests until EOF, dispatching each in its own goroutine.
// It returns after EOF once in-flight requests have finished, so a
// closing extension still receives final responses.
func (s *server) serve(in io.Reader) {
	reader := bufio.NewReaderSize(in, 64<<10)
	var wg sync.WaitGroup
	for {
		line, err := readLine(reader, maxLineBytes)
		if len(line) > 0 {
			wg.Add(1)
			go func(line []byte) {
				defer wg.Done()
				s.handleLine(line)
			}(line)
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				fmt.Fprintf(os.Stderr, "snmp-helper: read: %v\n", err)
			}
			break
		}
	}
	wg.Wait()
	s.shutdown()
}

// readLine reads one '\n'-terminated line, discarding (but reporting)
// input beyond limit bytes so a malformed peer cannot exhaust memory.
func readLine(r *bufio.Reader, limit int) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(buf)+len(chunk) <= limit {
			buf = append(buf, chunk...)
		} else if buf != nil {
			// Over limit: drop the buffered content, keep draining
			// to the newline, and surface a synthetic oversized line
			// that handleLine will reject as a parse error.
			buf = []byte("{")
		}
		switch {
		case err == nil:
			return buf, nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		default:
			return buf, err
		}
	}
}

func (s *server) handleLine(line []byte) {
	// Trim trailing newline/CR and skip blank lines.
	for len(line) > 0 && (line[len(line)-1] == '\n' || line[len(line)-1] == '\r' ||
		line[len(line)-1] == ' ' || line[len(line)-1] == '\t') {
		line = line[:len(line)-1]
	}
	if len(line) == 0 {
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(line, &req); err != nil {
		s.writeJSON(rpcResponse{JSONRPC: "2.0", ID: json.RawMessage("null"),
			Error: errf(codeParseError, "parse error: %v", err)})
		return
	}
	isNotification := len(req.ID) == 0
	if req.Method == "" {
		if !isNotification {
			s.writeJSON(rpcResponse{JSONRPC: "2.0", ID: req.ID,
				Error: errf(codeInvalidRequest, "missing method")})
		}
		return
	}
	result, rerr := s.dispatch(context.Background(), req.Method, req.Params)
	if isNotification {
		return // notifications never get a response
	}
	resp := rpcResponse{JSONRPC: "2.0", ID: req.ID}
	if rerr != nil {
		resp.Error = rerr
	} else {
		resp.Result = result
	}
	s.writeJSON(resp)
}

// dispatch routes one method call. A panic in any handler is converted
// to an internal error: bad input must never kill the helper.
func (s *server) dispatch(ctx context.Context, method string, params json.RawMessage) (result any, rerr *rpcError) {
	defer func() {
		if rec := recover(); rec != nil {
			result = nil
			rerr = errf(codeInternal, "internal error: %v", rec)
		}
	}()
	switch method {
	case "ping":
		return map[string]any{
			"version":   helperVersion,
			"protocols": []string{"v1", "v2c", "v3"},
			"name":      "snmp-helper",
			"methods": []string{
				"ping", "mib.load", "mib.resolve", "mib.format",
				"snmp.request", "snmp.walk", "trap.listen", "trap.stop",
				"simulator.start", "simulator.stop", "codegen.go",
			},
		}, nil
	case "mib.load":
		return s.mibLoad(params)
	case "mib.resolve":
		return s.mibResolve(params)
	case "mib.format":
		return s.mibFormat(params)
	case "snmp.request":
		return s.snmpRequest(ctx, params)
	case "snmp.walk":
		return s.snmpWalk(ctx, params)
	case "trap.listen":
		return s.trapListen(params)
	case "trap.stop":
		return s.trapStop()
	case "simulator.start":
		return s.simulatorStart(params)
	case "simulator.stop":
		return s.simulatorStop()
	case "codegen.go":
		return s.codegenGo(params)
	default:
		return nil, errf(codeMethodNotFound, "unknown method %q", method)
	}
}

func (s *server) shutdown() {
	s.lifeMu.Lock()
	defer s.lifeMu.Unlock()
	if s.trap != nil {
		s.trap.stop()
		s.trap = nil
	}
	if s.sim != nil {
		s.sim.stop()
		s.sim = nil
	}
}

// decodeParams unmarshals params into v, tolerating absent params.
func decodeParams(params json.RawMessage, v any) *rpcError {
	if len(params) == 0 || string(params) == "null" {
		return nil
	}
	if err := json.Unmarshal(params, v); err != nil {
		return errf(codeInvalidParams, "invalid params: %v", err)
	}
	return nil
}

func main() {
	s := newServer(os.Stdout)
	s.serve(os.Stdin)
}
