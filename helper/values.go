package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/netip"
	"strconv"
	"strings"
	"unicode/utf8"

	snmp "github.com/wasim-nihal/snmp4go"
)

// varbindJSON is the contract Varbind shape.
type varbindJSON struct {
	OID      string `json:"oid"`
	Name     string `json:"name,omitempty"`
	Type     string `json:"type"`
	Value    string `json:"value"`
	RawValue string `json:"rawValue,omitempty"`
}

func (s *server) varbindToJSON(vb snmp.Varbind) varbindJSON {
	out := varbindJSON{
		OID:  vb.OID.String(),
		Type: vb.Value.Kind.String(),
	}
	if name := s.formatOID(vb.OID); name != out.OID {
		out.Name = name
	}
	v := vb.Value
	switch v.Kind {
	case snmp.KindOctetString:
		if isPrintable(v.Bytes) {
			out.Value = string(v.Bytes)
		} else {
			out.Value = hex.EncodeToString(v.Bytes)
		}
		out.RawValue = hex.EncodeToString(v.Bytes)
	case snmp.KindOpaque:
		out.Value = hex.EncodeToString(v.Bytes)
		out.RawValue = out.Value
	case snmp.KindOID:
		out.Value = v.OID.String()
		if name := s.formatOID(v.OID); name != out.Value {
			out.RawValue = name
		}
	case snmp.KindIPAddress:
		out.Value = v.IP.String()
	case snmp.KindInteger32:
		out.Value = strconv.FormatInt(int64(v.Int), 10)
	case snmp.KindCounter32, snmp.KindGauge32, snmp.KindTimeTicks, snmp.KindCounter64:
		out.Value = strconv.FormatUint(v.Uint, 10)
	default: // NULL and exception values
		out.Value = v.Kind.String()
	}
	return out
}

func isPrintable(b []byte) bool {
	if !utf8.Valid(b) {
		return false
	}
	for _, r := range string(b) {
		if r < 0x20 && r != '\t' && r != '\n' && r != '\r' {
			return false
		}
		if r == 0x7f {
			return false
		}
	}
	return true
}

func (s *server) varbindsToJSON(vbs []snmp.Varbind) []varbindJSON {
	out := make([]varbindJSON, 0, len(vbs))
	for _, vb := range vbs {
		out = append(out, s.varbindToJSON(vb))
	}
	return out
}

// rawToString accepts a JSON string, number or bool as a textual value.
func rawToString(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		return str
	}
	return strings.TrimSpace(string(raw))
}

// parseValue builds an snmp.Value from a contract type name + textual
// value. Type names are case-insensitive and common aliases are accepted.
func (s *server) parseValue(typeName, value string) (snmp.Value, error) {
	t := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(typeName), " ", ""))
	switch t {
	case "", "octetstring", "string", "displaystring", "snmpadminstring":
		return snmp.StringValue(value), nil
	case "integer32", "integer", "int", "int32":
		n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 32)
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid Integer32 value %q", value)
		}
		return snmp.Integer32Value(int32(n)), nil
	case "oid", "objectidentifier":
		oid, err := s.resolveOID(value)
		if err != nil {
			return snmp.Value{}, err
		}
		return snmp.OIDValue(oid), nil
	case "ipaddress":
		ip, err := netip.ParseAddr(strings.TrimSpace(value))
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid IpAddress value %q", value)
		}
		return snmp.IPAddressValue(ip), nil
	case "counter32":
		n, err := parseUint(value, 32)
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid Counter32 value %q", value)
		}
		return snmp.Counter32Value(uint32(n)), nil
	case "gauge32", "unsigned32":
		n, err := parseUint(value, 32)
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid Gauge32 value %q", value)
		}
		return snmp.Gauge32Value(uint32(n)), nil
	case "timeticks":
		n, err := parseUint(value, 32)
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid TimeTicks value %q", value)
		}
		return snmp.TimeTicksValue(uint32(n)), nil
	case "counter64":
		n, err := parseUint(value, 64)
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid Counter64 value %q", value)
		}
		return snmp.Counter64Value(n), nil
	case "opaque":
		b, err := hex.DecodeString(strings.TrimPrefix(strings.TrimSpace(value), "0x"))
		if err != nil {
			return snmp.Value{}, fmt.Errorf("invalid Opaque hex value %q", value)
		}
		return snmp.OpaqueValue(b), nil
	case "null":
		return snmp.NullValue(), nil
	default:
		return snmp.Value{}, fmt.Errorf("unsupported value type %q", typeName)
	}
}

func parseUint(value string, bits int) (uint64, error) {
	return strconv.ParseUint(strings.TrimSpace(value), 10, bits)
}

// parseAccess maps contract/MIB access strings to snmp.Access.
func parseAccess(access string, fallback snmp.Access) snmp.Access {
	switch strings.ToLower(strings.TrimSpace(access)) {
	case "read-only", "readonly", "ro":
		return snmp.ReadOnly
	case "read-write", "readwrite", "rw":
		return snmp.ReadWrite
	case "read-create", "readcreate":
		return snmp.ReadCreate
	case "not-accessible":
		return snmp.NotAccessible
	case "accessible-for-notify":
		return snmp.AccessibleForNotify
	default:
		return fallback
	}
}

// parseAuthProtocol / parsePrivProtocol accept the spellings the
// extension UI is likely to send ("SHA256", "SHA-256", "AES", ...).
func parseAuthProtocol(name string) (snmp.AuthProtocol, error) {
	switch normalizeProto(name) {
	case "", "none", "noauth":
		return snmp.AuthNone, nil
	case "md5":
		return snmp.AuthMD5, nil
	case "sha", "sha1":
		return snmp.AuthSHA1, nil
	case "sha224":
		return snmp.AuthSHA224, nil
	case "sha256":
		return snmp.AuthSHA256, nil
	case "sha384":
		return snmp.AuthSHA384, nil
	case "sha512":
		return snmp.AuthSHA512, nil
	default:
		return snmp.AuthNone, fmt.Errorf("unsupported authProtocol %q", name)
	}
}

func parsePrivProtocol(name string) (snmp.PrivProtocol, error) {
	switch normalizeProto(name) {
	case "", "none", "nopriv":
		return snmp.PrivNone, nil
	case "des":
		return snmp.PrivDES, nil
	case "aes", "aes128":
		return snmp.PrivAES128, nil
	case "aes192":
		return snmp.PrivAES192, nil
	case "aes256":
		return snmp.PrivAES256, nil
	default:
		return snmp.PrivNone, fmt.Errorf("unsupported privProtocol %q", name)
	}
}

func normalizeProto(name string) string {
	n := strings.ToLower(strings.TrimSpace(name))
	n = strings.ReplaceAll(n, "-", "")
	n = strings.ReplaceAll(n, "_", "")
	n = strings.ReplaceAll(n, " ", "")
	return n
}

// userJSON is the contract v3 user shape.
type userJSON struct {
	Name           string `json:"name"`
	AuthProtocol   string `json:"authProtocol"`
	AuthPassphrase string `json:"authPassphrase"`
	PrivProtocol   string `json:"privProtocol"`
	PrivPassphrase string `json:"privPassphrase"`
}

func (u *userJSON) toUser() (*snmp.User, error) {
	if u == nil || u.Name == "" {
		return nil, fmt.Errorf("v3 user name is required")
	}
	auth, err := parseAuthProtocol(u.AuthProtocol)
	if err != nil {
		return nil, err
	}
	priv, err := parsePrivProtocol(u.PrivProtocol)
	if err != nil {
		return nil, err
	}
	return &snmp.User{
		Name:           u.Name,
		AuthProtocol:   auth,
		AuthPassphrase: u.AuthPassphrase,
		PrivProtocol:   priv,
		PrivPassphrase: u.PrivPassphrase,
	}, nil
}

// aliceUser is the simulator's built-in v3 test user.
func aliceUser() *snmp.User {
	return &snmp.User{
		Name:           "alice",
		AuthProtocol:   snmp.AuthSHA256,
		AuthPassphrase: "auth-password",
		PrivProtocol:   snmp.PrivAES128,
		PrivPassphrase: "priv-password",
	}
}
