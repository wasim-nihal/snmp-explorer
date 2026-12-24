package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	snmp "github.com/wasim-nihal/snmp4go"
)

// trapListener owns one running notification receiver (UDP or TCP).
type trapListener struct {
	cancel context.CancelFunc
	done   chan struct{}
	port   int
}

func (t *trapListener) stop() {
	t.cancel()
	<-t.done
}

func (s *server) trapListen(params json.RawMessage) (any, *rpcError) {
	var p struct {
		Port    int        `json:"port"`
		Network string     `json:"network"`
		Users   []userJSON `json:"users"` // optional extra v3 users
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	if p.Port < 0 || p.Port > 65535 {
		return nil, errf(codeInvalidParams, "trap.listen: port %d out of range", p.Port)
	}
	network := strings.ToLower(strings.TrimSpace(p.Network))
	if network == "" {
		network = "udp"
	}
	// v3 traps are decoded against known users; the simulator's alice
	// is included by default so simulator->listener testing works.
	users := map[string]*snmp.User{"alice": aliceUser()}
	for i := range p.Users {
		u, err := p.Users[i].toUser()
		if err != nil {
			return nil, errf(codeInvalidParams, "trap.listen users: %v", err)
		}
		users[u.Name] = u
	}
	addr := net.JoinHostPort("", strconv.Itoa(p.Port))
	handler := func(_ context.Context, msg *snmp.Message, source net.Addr) {
		s.pushTrap(msg, source)
	}

	// Bind first so bind failures are reported synchronously and the
	// actual port (for port 0) is known.
	ctx, cancel := context.WithCancel(context.Background())
	listener := &trapListener{cancel: cancel, done: make(chan struct{})}
	switch network {
	case "udp", "udp4", "udp6":
		pc, err := net.ListenPacket(network, addr)
		if err != nil {
			cancel()
			return nil, errf(codeSNMP, "trap.listen: %v", err)
		}
		listener.port = pc.LocalAddr().(*net.UDPAddr).Port
		go func() {
			defer close(listener.done)
			_ = snmp.ServeNotifications(ctx, pc, users, handler)
		}()
	case "tcp", "tcp4", "tcp6":
		ln, err := net.Listen(network, addr)
		if err != nil {
			cancel()
			return nil, errf(codeSNMP, "trap.listen: %v", err)
		}
		listener.port = ln.Addr().(*net.TCPAddr).Port
		go func() {
			defer close(listener.done)
			s.serveTrapTCP(ctx, ln, users, handler)
		}()
	default:
		cancel()
		return nil, errf(codeInvalidParams, "trap.listen: unsupported network %q", p.Network)
	}

	s.lifeMu.Lock()
	old := s.trap
	s.trap = listener
	s.lifeMu.Unlock()
	if old != nil {
		old.stop() // a new listen replaces the previous one
	}
	return map[string]any{"listening": true, "port": listener.port}, nil
}

func (s *server) trapStop() (any, *rpcError) {
	s.lifeMu.Lock()
	old := s.trap
	s.trap = nil
	s.lifeMu.Unlock()
	if old != nil {
		old.stop()
	}
	return map[string]any{"stopped": true}, nil
}

// serveTrapTCP accepts BER-framed notifications over TCP (RFC 3430).
// snmp4go's notification receiver is packet-oriented, so the stream
// framing is done here and decoding delegated to snmp.DecodeMessage.
func (s *server) serveTrapTCP(ctx context.Context, ln net.Listener,
	users map[string]*snmp.User, handler snmp.NotificationHandler) {
	var mu sync.Mutex
	conns := map[net.Conn]struct{}{}
	go func() {
		<-ctx.Done()
		ln.Close()
		mu.Lock()
		for c := range conns {
			c.Close()
		}
		mu.Unlock()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		mu.Lock()
		conns[conn] = struct{}{}
		mu.Unlock()
		go func(conn net.Conn) {
			defer func() {
				mu.Lock()
				delete(conns, conn)
				mu.Unlock()
				conn.Close()
			}()
			reader := bufio.NewReader(conn)
			for {
				data, err := readBERFrame(reader)
				if err != nil {
					return
				}
				msg, err := snmp.DecodeMessage(data, users)
				if err != nil || msg.PDU == nil {
					continue
				}
				handler(ctx, msg, conn.RemoteAddr())
				if msg.PDU.Type == snmp.PDUInformRequest {
					resp := &snmp.Message{
						Version:   msg.Version,
						Community: msg.Community,
						PDU: &snmp.PDU{
							Type:      snmp.PDUResponse,
							RequestID: msg.PDU.RequestID,
							Varbinds:  msg.PDU.Varbinds,
						},
					}
					if msg.Version == snmp.Version3 {
						resp.MsgID = msg.MsgID
						resp.SecurityModel = msg.SecurityModel
						resp.EngineID = msg.EngineID
						resp.EngineBoots = msg.EngineBoots
						resp.EngineTime = msg.EngineTime
						resp.ContextEngineID = msg.ContextEngineID
						resp.ContextName = msg.ContextName
						resp.UserName = msg.UserName
						resp.User = users[msg.UserName]
					}
					if encoded, err := resp.Encode(); err == nil {
						_, _ = conn.Write(encoded)
					}
				}
			}
		}(conn)
	}
}

// readBERFrame reads one BER TLV (tag + length + content).
func readBERFrame(r *bufio.Reader) ([]byte, error) {
	head := make([]byte, 2)
	if _, err := io.ReadFull(r, head); err != nil {
		return nil, err
	}
	length := int(head[1])
	header := head
	if head[1]&0x80 != 0 {
		n := int(head[1] & 0x7f)
		if n == 0 || n > 4 {
			return nil, fmt.Errorf("invalid BER length form")
		}
		ext := make([]byte, n)
		if _, err := io.ReadFull(r, ext); err != nil {
			return nil, err
		}
		header = append(header, ext...)
		length = 0
		for _, b := range ext {
			length = length<<8 | int(b)
		}
	}
	if length > 1<<20 {
		return nil, fmt.Errorf("BER message too large: %d bytes", length)
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	return append(header, body...), nil
}

// pushTrap converts a decoded notification into a trap.received push.
func (s *server) pushTrap(msg *snmp.Message, source net.Addr) {
	if msg.PDU == nil {
		return
	}
	version := "v2c"
	switch msg.Version {
	case snmp.Version1:
		version = "v1"
	case snmp.Version3:
		version = "v3"
	}
	trapOID := ""
	if msg.PDU.Type == snmp.PDUTrapV1 {
		if msg.PDU.GenericTrap >= 0 && msg.PDU.GenericTrap <= 5 {
			trapOID = fmt.Sprintf("1.3.6.1.6.3.1.1.5.%d", msg.PDU.GenericTrap+1)
		} else if msg.PDU.Enterprise != nil {
			trapOID = msg.PDU.Enterprise.Append(0, uint32(msg.PDU.SpecificTrap)).String()
		}
	} else {
		for _, vb := range msg.PDU.Varbinds {
			if vb.OID.Equal(snmp.OIDSnmpTrapOID) && vb.Value.Kind == snmp.KindOID {
				trapOID = vb.Value.OID.String()
				break
			}
		}
	}
	params := map[string]any{
		"source":    source.String(),
		"version":   version,
		"trapOid":   trapOID,
		"varbinds":  s.varbindsToJSON(msg.PDU.Varbinds),
		"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		"pduType":   msg.PDU.Type.String(),
	}
	if trapOID != "" {
		if oid, err := snmp.ParseOID(trapOID); err == nil {
			if name := s.formatOID(oid); name != trapOID {
				params["trapName"] = name
			}
		}
	}
	if msg.UserName != "" {
		params["userName"] = msg.UserName
	}
	s.notify("trap.received", params)
}
