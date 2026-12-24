package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	snmp "github.com/wasim-nihal/snmp4go"
	"github.com/wasim-nihal/snmp4go/mib"
)

// ---- Wire types (see CONTRACT.md) ----

type enumJSON struct {
	Name  string `json:"name"`
	Value int64  `json:"value"`
}

type mibObjectJSON struct {
	Name        string     `json:"name"`
	OID         string     `json:"oid"`
	Kind        string     `json:"kind"`
	Syntax      string     `json:"syntax"`
	Access      string     `json:"access"`
	Status      string     `json:"status"`
	Description string     `json:"description"`
	Index       []string   `json:"index"`
	Enums       []enumJSON `json:"enums"`
	ParentOID   string     `json:"parentOid"`
}

type moduleJSON struct {
	Name    string          `json:"name"`
	Objects []mibObjectJSON `json:"objects"`
}

type fileJSON struct {
	Name    string `json:"name"`
	Content string `json:"content"`
}

// mibState holds loaded modules. Loading a module whose name is already
// loaded replaces the previous copy. All registry access is serialised
// because mib.Registry is not safe for concurrent mutation.
type mibState struct {
	mu       sync.RWMutex
	modules  []*mib.Module // load order
	registry *mib.Registry
}

func newMibState() *mibState {
	return &mibState{registry: mib.NewRegistry()}
}

// rebuild re-resolves every object from scratch (parents may have been
// replaced). Caller must hold mu (write).
func (m *mibState) rebuild() {
	for _, mod := range m.modules {
		for _, o := range mod.Objects {
			o.OID = nil
		}
	}
	m.registry = mib.NewRegistry(m.modules...)
}

func (s *server) mibLoad(params json.RawMessage) (any, *rpcError) {
	var p struct {
		Files []fileJSON `json:"files"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	type loadError struct {
		File    string `json:"file"`
		Message string `json:"message"`
	}
	errs := []loadError{}

	s.mibs.mu.Lock()
	for _, f := range p.Files {
		mod, err := mib.Parse(f.Content)
		if err != nil {
			errs = append(errs, loadError{File: f.Name, Message: err.Error()})
			continue
		}
		replaced := false
		for i, existing := range s.mibs.modules {
			if existing.Name == mod.Name {
				s.mibs.modules[i] = mod
				replaced = true
				break
			}
		}
		if !replaced {
			s.mibs.modules = append(s.mibs.modules, mod)
		}
	}
	s.mibs.rebuild()
	loadedNames := map[string]bool{}
	for _, mod := range s.mibs.modules {
		loadedNames[mod.Name] = true
	}
	out := builtinModules(loadedNames)
	for _, mod := range s.mibs.modules {
		out = append(out, moduleToJSON(s.mibs.registry, mod))
	}
	unresolved := s.mibs.registry.Unresolved()
	s.mibs.mu.Unlock()

	if unresolved == nil {
		unresolved = []string{}
	}
	if out == nil {
		out = []moduleJSON{}
	}
	return map[string]any{
		"modules":    out,
		"unresolved": unresolved,
		"errors":     errs,
	}, nil
}

// moduleToJSON converts a parsed module, classifying objects into the
// contract kinds. Type/SEQUENCE definitions carry no OID and are omitted.
func moduleToJSON(reg *mib.Registry, mod *mib.Module) moduleJSON {
	// Classify tables/entries/columns structurally.
	tables := map[string]bool{}
	entries := map[string]bool{}
	for _, t := range mod.Tables() {
		tables[t.Name] = true
		if e := mod.EntryFor(t); e != nil {
			entries[e.Name] = true
		}
	}
	objects := []mibObjectJSON{}
	for _, o := range mod.Objects {
		kind, ok := contractKind(o, tables, entries)
		if !ok {
			continue
		}
		syntax := o.Syntax.Name
		if o.Syntax.SequenceOf != "" {
			syntax = "SEQUENCE OF " + o.Syntax.SequenceOf
		}
		_, enum, ord := reg.ResolveSyntax(o.Syntax)
		enums := []enumJSON{}
		for _, name := range ord {
			enums = append(enums, enumJSON{Name: name, Value: enum[name]})
		}
		if len(enums) == 0 && len(enum) > 0 { // no recorded order
			names := make([]string, 0, len(enum))
			for name := range enum {
				names = append(names, name)
			}
			sort.Strings(names)
			for _, name := range names {
				enums = append(enums, enumJSON{Name: name, Value: enum[name]})
			}
		}
		oidStr, parent := "", ""
		if o.OID != nil {
			oidStr = o.OID.String()
			if len(o.OID) >= 2 {
				parent = o.OID.Parent().String()
			}
		}
		index := o.Index
		if index == nil {
			index = []string{}
		}
		objects = append(objects, mibObjectJSON{
			Name: o.Name, OID: oidStr, Kind: kind, Syntax: syntax,
			Access: o.Access, Status: o.Status, Description: o.Description,
			Index: index, Enums: enums, ParentOID: parent,
		})
	}
	return moduleJSON{Name: mod.Name, Objects: objects}
}

func contractKind(o *mib.Object, tables, entries map[string]bool) (string, bool) {
	switch o.Kind {
	case mib.KindObjectType:
		switch {
		case tables[o.Name]:
			return "table", true
		case entries[o.Name]:
			return "entry", true
		case entries[o.Parent]:
			return "column", true
		default:
			return "scalar", true
		}
	case mib.KindNotification, mib.KindTrap:
		return "notification", true
	case mib.KindIdentity, mib.KindModuleID:
		return "identity", true
	case mib.KindOID:
		return "node", true
	case mib.KindGroup:
		return "group", true
	case mib.KindCompliance:
		return "compliance", true
	default: // TEXTUAL-CONVENTION, TYPE, SEQUENCE
		return "", false
	}
}

// resolveOID parses a numeric OID, a bare MIB name, or name.numeric.suffix
// against loaded modules first, then the built-in objects.
func (s *server) resolveOID(query string) (snmp.OID, error) {
	q := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(query), "."))
	if q == "" {
		return nil, fmt.Errorf("empty OID query")
	}
	if oid, err := snmp.ParseOID(q); err == nil {
		return oid, nil
	}
	s.mibs.mu.RLock()
	oid, err := s.mibs.registry.ParseOID(q)
	s.mibs.mu.RUnlock()
	if err == nil {
		return oid, nil
	}
	// Built-in fallback: split trailing numeric arcs off the name.
	name, suffix := splitNameSuffix(q)
	if base, ok := builtinByName[name]; ok {
		return append(base.Clone(), suffix...), nil
	}
	return nil, fmt.Errorf("unknown MIB name %q", query)
}

// splitNameSuffix splits "sysDescr.0.1" into ("sysDescr", [0 1]).
func splitNameSuffix(q string) (string, []uint32) {
	name := q
	var suffix []uint32
	for {
		i := strings.LastIndexByte(name, '.')
		if i < 0 {
			break
		}
		n, err := strconv.ParseUint(name[i+1:], 10, 32)
		if err != nil {
			break
		}
		suffix = append([]uint32{uint32(n)}, suffix...)
		name = name[:i]
		if _, ok := builtinByName[name]; ok {
			break
		}
	}
	return name, suffix
}

// formatOID renders an OID as longest-known-name + numeric suffix,
// considering loaded modules and built-ins (loaded wins ties).
func (s *server) formatOID(oid snmp.OID) string {
	s.mibs.mu.RLock()
	loadedName, loadedSuffix := s.mibs.registry.Name(oid)
	s.mibs.mu.RUnlock()

	bestName, bestLen := "", -1
	for _, b := range builtinParsed {
		if oid.HasPrefix(b.oid) && len(b.oid) > bestLen {
			bestName, bestLen = b.name, len(b.oid)
		}
	}
	loadedLen := len(oid) - len(loadedSuffix)
	if loadedName != "" && loadedLen >= bestLen {
		if len(loadedSuffix) == 0 {
			return loadedName
		}
		return loadedName + "." + joinArcs(loadedSuffix)
	}
	if bestName != "" {
		if bestLen == len(oid) {
			return bestName
		}
		return bestName + "." + joinArcs(oid[bestLen:])
	}
	return oid.String()
}

func joinArcs(oid snmp.OID) string {
	parts := make([]string, len(oid))
	for i, arc := range oid {
		parts[i] = strconv.FormatUint(uint64(arc), 10)
	}
	return strings.Join(parts, ".")
}

func (s *server) mibResolve(params json.RawMessage) (any, *rpcError) {
	var p struct {
		Query string `json:"query"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	oid, err := s.resolveOID(p.Query)
	if err != nil {
		return nil, errf(codeNotFound, "%v", err)
	}
	return map[string]any{"oid": oid.String(), "name": s.formatOID(oid)}, nil
}

func (s *server) mibFormat(params json.RawMessage) (any, *rpcError) {
	var p struct {
		OID string `json:"oid"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	oid, err := s.resolveOID(p.OID)
	if err != nil {
		return nil, errf(codeNotFound, "%v", err)
	}
	return map[string]any{"name": s.formatOID(oid)}, nil
}

var goIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func (s *server) codegenGo(params json.RawMessage) (any, *rpcError) {
	var p struct {
		Files       []fileJSON `json:"files"`
		PackageName string     `json:"packageName"`
	}
	if rerr := decodeParams(params, &p); rerr != nil {
		return nil, rerr
	}
	if len(p.Files) == 0 {
		return nil, errf(codeInvalidParams, "codegen.go: no files supplied")
	}
	pkg := p.PackageName
	if pkg == "" {
		pkg = "mibgen"
	}
	if !goIdent.MatchString(pkg) {
		return nil, errf(codeInvalidParams, "codegen.go: invalid package name %q", pkg)
	}
	// Parse every supplied file so cross-module references resolve,
	// then generate for the first file (per contract).
	var modules []*mib.Module
	var first *mib.Module
	for i, f := range p.Files {
		mod, err := mib.Parse(f.Content)
		if err != nil {
			if i == 0 {
				return nil, errf(codeInvalidParams, "codegen.go: parse %s: %v", f.Name, err)
			}
			continue
		}
		if i == 0 {
			first = mod
		}
		modules = append(modules, mod)
	}
	// Include already-loaded modules as resolution context.
	s.mibs.mu.RLock()
	seen := map[string]bool{}
	for _, m := range modules {
		seen[m.Name] = true
	}
	for _, m := range s.mibs.modules {
		if !seen[m.Name] {
			modules = append(modules, m)
		}
	}
	s.mibs.mu.RUnlock()
	// Fresh copies would avoid mutating loaded modules' OIDs; resolution
	// only fills OIDs in, and rebuild() resets them on next load.
	reg := mib.NewRegistry(modules...)
	code, err := mib.Generate(reg, first, mib.GenerateOptions{Package: pkg})
	if err != nil {
		return nil, errf(codeInternal, "codegen.go: %v", err)
	}
	return map[string]any{"code": string(code)}, nil
}
