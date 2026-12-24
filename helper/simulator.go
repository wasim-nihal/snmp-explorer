package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"strconv"
	"strings"

	snmp "github.com/wasim-nihal/snmp4go"
)

// simulator owns one running mock agent.
type simulator struct {
	cancel context.CancelFunc
	done   chan struct{}
	port   int
}

func (sim *simulator) stop() {
	sim.cancel()
	<-sim.done
}

// simulator.start serves the given scalar objects plus the system group
// (and snmp4go's standard framework MIBs). Access is granted to the
// configured community (read-write, v1/v2c) and to the built-in v3
// test user alice (SHA-256/AES-128, auth-password/priv-password),
// also read-write, so SET and v3 flows can be exercised offline.
func (s *server) simulatorStart(params json.RawMessage) (any, *rpcError) {
	var p struct {
		Port      int    `json:"port"`
		Network   string `json:"network"`
		Community string `json:"community"`
		Objects   []struct {
			OID    string          `json:"oid"`
			Type   string          `json:"type"`
			Value  json.RawMessage `json:"value"`
			Access string          `json:"access"`
		} `json:"objects"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	if p.Port < 0 || p.Port > 65535 {
		return nil, errf(codeInvalidParams, "simulator.start: port %d out of range", p.Port)
	}
	network := strings.ToLower(strings.TrimSpace(p.Network))
	if network == "" {
		network = "udp"
	}
	community := p.Community
	if community == "" {
		community = "public"
	}

	// System-group overrides ride in SystemConfig so they are not
	// shadowed by the agent's own system scalars; everything else is
	// registered as a generic scalar.
	sys := snmp.SystemConfig{
		Descr:    "SNMP Explorer simulator (snmp4go)",
		ObjectID: snmp.MustOID("1.3.6.1.4.1.99999"),
		Name:     "simulator",
		Services: 72,
	}
	var objects []snmp.ManagedObject
	seen := map[string]bool{}
	for _, in := range p.Objects {
		oid, err := s.resolveOID(in.OID)
		if err != nil {
			return nil, errf(codeNotFound, "simulator.start object: %v", err)
		}
		// Accept instance OIDs (sysName.0) as well as object OIDs.
		if len(oid) > 2 && oid[len(oid)-1] == 0 {
			oid = oid.Parent()
		}
		value, err := s.parseValue(in.Type, rawToString(in.Value))
		if err != nil {
			return nil, errf(codeInvalidParams, "simulator.start object %s: %v", in.OID, err)
		}
		text := rawToString(in.Value)
		switch {
		case oid.Equal(snmp.OIDSysDescr):
			sys.Descr = text
			continue
		case oid.Equal(snmp.OIDSysContact):
			sys.Contact = text
			continue
		case oid.Equal(snmp.OIDSysName):
			sys.Name = text
			continue
		case oid.Equal(snmp.OIDSysLocation):
			sys.Location = text
			continue
		case oid.Equal(snmp.OIDSysServices):
			if value.Kind == snmp.KindInteger32 {
				sys.Services = value.Int
			}
			continue
		case oid.Equal(snmp.OIDSysObjectID):
			if value.Kind == snmp.KindOID {
				sys.ObjectID = value.OID
			}
			continue
		case oid.Equal(snmp.OIDSysUpTime):
			continue // always the agent's real uptime
		}
		if seen[oid.String()] {
			continue // first definition wins
		}
		seen[oid.String()] = true
		objects = append(objects, genericScalar(oid, parseAccess(in.Access, snmp.ReadWrite), value))
	}

	rw := snmp.ViewPolicy{
		Read:  snmp.View{All: true},
		Write: snmp.View{All: true},
	}
	agent, err := snmp.NewAgent(snmp.AgentConfig{
		Communities:  []snmp.Community{{Name: community, Policy: rw}},
		Users:        []*snmp.User{aliceUser()},
		UserPolicies: map[string]snmp.ViewPolicy{"alice": rw},
		System:       sys,
	})
	if err != nil {
		return nil, errf(codeInternal, "simulator.start: %v", err)
	}
	agent.Register(objects...)

	addr := net.JoinHostPort("", strconv.Itoa(p.Port))
	ctx, cancel := context.WithCancel(context.Background())
	sim := &simulator{cancel: cancel, done: make(chan struct{})}
	switch network {
	case "udp", "udp4", "udp6":
		pc, err := net.ListenPacket(network, addr)
		if err != nil {
			cancel()
			return nil, errf(codeSNMP, "simulator.start: %v", err)
		}
		sim.port = pc.LocalAddr().(*net.UDPAddr).Port
		go func() {
			defer close(sim.done)
			_ = agent.ServePacketConn(ctx, pc)
		}()
	case "tcp", "tcp4", "tcp6":
		ln, err := net.Listen(network, addr)
		if err != nil {
			cancel()
			return nil, errf(codeSNMP, "simulator.start: %v", err)
		}
		sim.port = ln.Addr().(*net.TCPAddr).Port
		go func() {
			defer close(sim.done)
			_ = agent.ServeListener(ctx, ln)
		}()
	default:
		cancel()
		return nil, errf(codeInvalidParams, "simulator.start: unsupported network %q", p.Network)
	}

	s.lifeMu.Lock()
	old := s.sim
	s.sim = sim
	s.lifeMu.Unlock()
	if old != nil {
		old.stop() // a new start replaces the previous simulator
	}
	return map[string]any{
		"running":   true,
		"port":      sim.port,
		"network":   network,
		"community": community,
		"v3User": map[string]any{
			"name": "alice", "authProtocol": "SHA256",
			"authPassphrase": "auth-password",
			"privProtocol":   "AES128", "privPassphrase": "priv-password",
		},
	}, nil
}

func (s *server) simulatorStop() (any, *rpcError) {
	s.lifeMu.Lock()
	old := s.sim
	s.sim = nil
	s.lifeMu.Unlock()
	if old != nil {
		old.stop()
	}
	return map[string]any{"stopped": true}, nil
}

// genericScalar serves one typed value, rejecting SETs of a different
// SMI kind (Gauge32/Unsigned32 share a kind, as on the wire).
func genericScalar(oid snmp.OID, access snmp.Access, initial snmp.Value) snmp.ManagedObject {
	kind := initial.Kind
	return snmp.NewScalar[snmp.Value](oid, access, initial,
		func(v snmp.Value) snmp.Value { return v },
		func(v snmp.Value) (snmp.Value, error) {
			if v.Kind != kind {
				return snmp.Value{}, &snmp.MOError{
					Status: snmp.ErrWrongType,
					Msg:    fmt.Sprintf("want %s, got %s", kind, v.Kind),
				}
			}
			return v, nil
		})
}
