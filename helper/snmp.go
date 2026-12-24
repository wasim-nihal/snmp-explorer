package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"time"

	snmp "github.com/wasim-nihal/snmp4go"
)

// targetJSON is the contract Target shape.
type targetJSON struct {
	Host        string    `json:"host"`
	Port        int       `json:"port"`
	Network     string    `json:"network"`
	Version     string    `json:"version"`
	Community   string    `json:"community"`
	User        *userJSON `json:"user"`
	ContextName string    `json:"contextName"`
	TimeoutMs   int       `json:"timeoutMs"`
	Retries     *int      `json:"retries"`
}

func (t *targetJSON) toTarget() (snmp.Target, time.Duration, error) {
	host := strings.TrimSpace(t.Host)
	if host == "" {
		return snmp.Target{}, 0, fmt.Errorf("target.host is required")
	}
	port := t.Port
	if port == 0 {
		port = 161
	}
	if port < 1 || port > 65535 {
		return snmp.Target{}, 0, fmt.Errorf("target.port %d out of range", port)
	}
	network := strings.ToLower(strings.TrimSpace(t.Network))
	if network == "" {
		network = "udp"
	}
	switch network {
	case "udp", "udp4", "udp6", "tcp", "tcp4", "tcp6":
	default:
		return snmp.Target{}, 0, fmt.Errorf("unsupported network %q", t.Network)
	}
	var version snmp.Version
	switch strings.ToLower(strings.TrimSpace(t.Version)) {
	case "", "v2c", "2c", "2":
		version = snmp.Version2c
	case "v1", "1":
		version = snmp.Version1
	case "v3", "3":
		version = snmp.Version3
	default:
		return snmp.Target{}, 0, fmt.Errorf("unsupported version %q", t.Version)
	}
	timeout := time.Duration(t.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	if timeout > 60*time.Second {
		timeout = 60 * time.Second
	}
	retries := 1
	noRetry := false
	if t.Retries != nil {
		retries = *t.Retries
		if retries <= 0 {
			retries, noRetry = 0, true
		}
		if retries > 10 {
			retries = 10
		}
	}
	target := snmp.Target{
		Network:     network,
		Address:     net.JoinHostPort(host, strconv.Itoa(port)),
		Version:     version,
		Community:   t.Community,
		ContextName: t.ContextName,
		Timeout:     timeout,
		Retries:     retries,
		NoRetry:     noRetry,
	}
	if version != snmp.Version3 && target.Community == "" {
		target.Community = "public"
	}
	if version == snmp.Version3 {
		user, err := t.User.toUser()
		if err != nil {
			return snmp.Target{}, 0, err
		}
		target.User = user
	}
	// Overall budget: discovery (v3) + request, each with retries,
	// plus slack. The per-attempt timeout inside snmp4go is what
	// normally fires first.
	attempts := time.Duration(retries + 1)
	budget := timeout*attempts*2 + 2*time.Second
	return target, budget, nil
}

// dialTarget dials with the overall budget applied.
func dialTarget(ctx context.Context, tj *targetJSON) (*snmp.Client, context.Context, context.CancelFunc, *rpcError) {
	target, budget, err := tj.toTarget()
	if err != nil {
		return nil, nil, nil, errf(codeInvalidParams, "%v", err)
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	client, err := snmp.Dial(ctx, target)
	if err != nil {
		cancel()
		return nil, nil, nil, errf(codeSNMP, "%v", err)
	}
	return client, ctx, cancel, nil
}

func (s *server) snmpRequest(ctx context.Context, params json.RawMessage) (any, *rpcError) {
	var p struct {
		Target         targetJSON `json:"target"`
		Op             string     `json:"op"`
		OIDs           []string   `json:"oids"`
		MaxRepetitions *int       `json:"maxRepetitions"`
		NonRepeaters   *int       `json:"nonRepeaters"`
		Varbinds       []struct {
			OID   string          `json:"oid"`
			Type  string          `json:"type"`
			Value json.RawMessage `json:"value"`
		} `json:"varbinds"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	op := strings.ToLower(strings.TrimSpace(p.Op))

	client, ctx, cancel, rerr := dialTarget(ctx, &p.Target)
	if rerr != nil {
		return nil, rerr
	}
	defer cancel()
	defer client.Close()

	var vbs []snmp.Varbind
	var err error
	switch op {
	case "get", "getnext", "getbulk":
		if len(p.OIDs) == 0 {
			return nil, errf(codeInvalidParams, "snmp.request %s: no oids supplied", op)
		}
		oids := make([]snmp.OID, 0, len(p.OIDs))
		for _, q := range p.OIDs {
			oid, oerr := s.resolveOID(q)
			if oerr != nil {
				return nil, errf(codeNotFound, "%v", oerr)
			}
			oids = append(oids, oid)
		}
		switch op {
		case "get":
			vbs, err = client.Get(ctx, oids...)
		case "getnext":
			vbs, err = client.GetNext(ctx, oids...)
		case "getbulk":
			maxRep := 10
			if p.MaxRepetitions != nil {
				maxRep = *p.MaxRepetitions
			}
			if maxRep < 0 {
				return nil, errf(codeInvalidParams, "maxRepetitions must not be negative")
			}
			if maxRep > 1000 {
				maxRep = 1000
			}
			nonRep := 0
			if p.NonRepeaters != nil {
				nonRep = *p.NonRepeaters
			}
			vbs, err = client.GetBulk(ctx, int32(nonRep), int32(maxRep), oids...)
		}
	case "set":
		if len(p.Varbinds) == 0 {
			return nil, errf(codeInvalidParams, "snmp.request set: no varbinds supplied")
		}
		setVBs := make([]snmp.Varbind, 0, len(p.Varbinds))
		for _, in := range p.Varbinds {
			oid, oerr := s.resolveOID(in.OID)
			if oerr != nil {
				return nil, errf(codeNotFound, "%v", oerr)
			}
			value, verr := s.parseValue(in.Type, rawToString(in.Value))
			if verr != nil {
				return nil, errf(codeInvalidParams, "%v", verr)
			}
			setVBs = append(setVBs, snmp.Varbind{OID: oid, Value: value})
		}
		vbs, err = client.Set(ctx, setVBs...)
	default:
		return nil, errf(codeInvalidParams, "unsupported op %q (want get|getnext|getbulk|set)", p.Op)
	}

	if err != nil {
		var pduErr *snmp.PDUError
		if errors.As(err, &pduErr) {
			// Agent-level error-status is a result, not a transport
			// failure, per the contract's errorStatus/errorIndex.
			return map[string]any{
				"varbinds":        []varbindJSON{},
				"errorStatus":     pduErr.Status.String(),
				"errorStatusCode": int32(pduErr.Status),
				"errorIndex":      pduErr.Index,
			}, nil
		}
		return nil, errf(codeSNMP, "%v", err)
	}
	return map[string]any{"varbinds": s.varbindsToJSON(vbs)}, nil
}

var errWalkLimit = errors.New("walk limit reached")

func (s *server) snmpWalk(ctx context.Context, params json.RawMessage) (any, *rpcError) {
	var p struct {
		Target      targetJSON `json:"target"`
		RootOID     string     `json:"rootOid"`
		Bulk        bool       `json:"bulk"`
		MaxVarbinds *int       `json:"maxVarbinds"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	root, err := s.resolveOID(p.RootOID)
	if err != nil {
		return nil, errf(codeNotFound, "%v", err)
	}
	maxVarbinds := 10000
	if p.MaxVarbinds != nil {
		maxVarbinds = *p.MaxVarbinds
	}
	if maxVarbinds <= 0 {
		return nil, errf(codeInvalidParams, "maxVarbinds must be positive")
	}
	if maxVarbinds > 100000 {
		maxVarbinds = 100000
	}

	target, _, terr := p.Target.toTarget()
	if terr != nil {
		return nil, errf(codeInvalidParams, "%v", terr)
	}
	// A walk is many round trips; give it a generous but finite budget.
	// A dead agent still fails fast via the per-attempt timeout.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	client, err := snmp.Dial(ctx, target)
	if err != nil {
		return nil, errf(codeSNMP, "%v", err)
	}
	defer client.Close()

	vbs := []snmp.Varbind{}
	truncated := false
	collect := func(vb snmp.Varbind) error {
		if len(vbs) >= maxVarbinds {
			truncated = true
			return errWalkLimit
		}
		vbs = append(vbs, vb)
		return nil
	}
	if p.Bulk && target.Version != snmp.Version1 {
		err = client.BulkWalk(ctx, root, 25, collect)
	} else {
		// GETBULK does not exist in v1; fall back to GETNEXT walk.
		err = client.Walk(ctx, root, collect)
	}
	if err != nil && !errors.Is(err, errWalkLimit) {
		var pduErr *snmp.PDUError
		if errors.As(err, &pduErr) && len(vbs) > 0 {
			// Partial results are more useful than none.
			return map[string]any{
				"varbinds":        s.varbindsToJSON(vbs),
				"truncated":       truncated,
				"errorStatus":     pduErr.Status.String(),
				"errorStatusCode": int32(pduErr.Status),
				"errorIndex":      pduErr.Index,
			}, nil
		}
		return nil, errf(codeSNMP, "%v", err)
	}
	return map[string]any{
		"varbinds":  s.varbindsToJSON(vbs),
		"truncated": truncated,
	}, nil
}
