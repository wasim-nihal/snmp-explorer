package main

import snmp "github.com/wasim-nihal/snmp4go"

// Built-in standard objects so resolve/format/tree work before the user
// loads any MIB files: SMI roots, the SNMPv2-MIB system group, the
// interfaces group with ifTable basics, and common notification OIDs.
// Loaded MIB modules take precedence over these on name/OID ties.

type builtinObject struct {
	module string
	obj    mibObjectJSON
}

func bo(module, name, oid, kind, syntax, access, descr string) builtinObject {
	return builtinObject{module: module, obj: mibObjectJSON{
		Name: name, OID: oid, Kind: kind, Syntax: syntax, Access: access,
		Status: "current", Description: descr,
		Index: []string{}, Enums: []enumJSON{}, ParentOID: parentOIDString(oid),
	}}
}

func parentOIDString(oid string) string {
	o, err := snmp.ParseOID(oid)
	if err != nil || len(o) < 2 {
		return ""
	}
	return o.Parent().String()
}

var builtinObjects = []builtinObject{
	// SNMPv2-SMI roots.
	bo("SNMPv2-SMI", "iso", "1", "node", "", "", "ISO root."),
	bo("SNMPv2-SMI", "org", "1.3", "node", "", "", "Identified organizations."),
	bo("SNMPv2-SMI", "dod", "1.3.6", "node", "", "", "US Department of Defense."),
	bo("SNMPv2-SMI", "internet", "1.3.6.1", "node", "", "", "Internet subtree."),
	bo("SNMPv2-SMI", "directory", "1.3.6.1.1", "node", "", "", "Directory subtree."),
	bo("SNMPv2-SMI", "mgmt", "1.3.6.1.2", "node", "", "", "Management subtree."),
	bo("SNMPv2-SMI", "mib-2", "1.3.6.1.2.1", "node", "", "", "MIB-2 subtree."),
	bo("SNMPv2-SMI", "transmission", "1.3.6.1.2.1.10", "node", "", "", "Transmission media."),
	bo("SNMPv2-SMI", "experimental", "1.3.6.1.3", "node", "", "", "Experimental subtree."),
	bo("SNMPv2-SMI", "private", "1.3.6.1.4", "node", "", "", "Private subtree."),
	bo("SNMPv2-SMI", "enterprises", "1.3.6.1.4.1", "node", "", "", "Enterprise subtree."),
	bo("SNMPv2-SMI", "security", "1.3.6.1.5", "node", "", "", "Security subtree."),
	bo("SNMPv2-SMI", "snmpV2", "1.3.6.1.6", "node", "", "", "SNMPv2 subtree."),
	bo("SNMPv2-SMI", "snmpModules", "1.3.6.1.6.3", "node", "", "", "SNMP modules."),
	bo("SNMPv2-SMI", "snmpTraps", "1.3.6.1.6.3.1.1.5", "node", "", "", "Standard trap OIDs."),

	// SNMPv2-MIB system group.
	bo("SNMPv2-MIB", "system", "1.3.6.1.2.1.1", "node", "", "", "System group."),
	bo("SNMPv2-MIB", "sysDescr", "1.3.6.1.2.1.1.1", "scalar", "DisplayString", "read-only", "A textual description of the entity."),
	bo("SNMPv2-MIB", "sysObjectID", "1.3.6.1.2.1.1.2", "scalar", "OBJECT IDENTIFIER", "read-only", "The vendor's authoritative identification of the network management subsystem."),
	bo("SNMPv2-MIB", "sysUpTime", "1.3.6.1.2.1.1.3", "scalar", "TimeTicks", "read-only", "Time since the network management portion of the system was last re-initialized."),
	bo("SNMPv2-MIB", "sysContact", "1.3.6.1.2.1.1.4", "scalar", "DisplayString", "read-write", "The textual identification of the contact person for this managed node."),
	bo("SNMPv2-MIB", "sysName", "1.3.6.1.2.1.1.5", "scalar", "DisplayString", "read-write", "An administratively-assigned name for this managed node."),
	bo("SNMPv2-MIB", "sysLocation", "1.3.6.1.2.1.1.6", "scalar", "DisplayString", "read-write", "The physical location of this node."),
	bo("SNMPv2-MIB", "sysServices", "1.3.6.1.2.1.1.7", "scalar", "Integer32", "read-only", "A value indicating the set of services that this entity primarily offers."),
	bo("SNMPv2-MIB", "sysORLastChange", "1.3.6.1.2.1.1.8", "scalar", "TimeStamp", "read-only", "The value of sysUpTime at the time of the most recent change in state or value of any instance of sysORID."),
	bo("SNMPv2-MIB", "sysORTable", "1.3.6.1.2.1.1.9", "table", "SEQUENCE OF SysOREntry", "not-accessible", "The table listing the capabilities of the local SNMP application."),
	bo("SNMPv2-MIB", "snmp", "1.3.6.1.2.1.11", "node", "", "", "SNMP group."),
	bo("SNMPv2-MIB", "snmpTrapOID", "1.3.6.1.6.3.1.1.4.1", "scalar", "OBJECT IDENTIFIER", "accessible-for-notify", "The authoritative identification of the notification currently being sent."),
	bo("SNMPv2-MIB", "coldStart", "1.3.6.1.6.3.1.1.5.1", "notification", "", "", "Agent is reinitializing; configuration may have changed."),
	bo("SNMPv2-MIB", "warmStart", "1.3.6.1.6.3.1.1.5.2", "notification", "", "", "Agent is reinitializing; configuration is unchanged."),
	bo("SNMPv2-MIB", "linkDown", "1.3.6.1.6.3.1.1.5.3", "notification", "", "", "A communication link has failed."),
	bo("SNMPv2-MIB", "linkUp", "1.3.6.1.6.3.1.1.5.4", "notification", "", "", "A communication link has come up."),
	bo("SNMPv2-MIB", "authenticationFailure", "1.3.6.1.6.3.1.1.5.5", "notification", "", "", "The agent received a protocol message that is not properly authenticated."),

	// IF-MIB interfaces group / ifTable basics.
	bo("IF-MIB", "interfaces", "1.3.6.1.2.1.2", "node", "", "", "Interfaces group."),
	bo("IF-MIB", "ifNumber", "1.3.6.1.2.1.2.1", "scalar", "Integer32", "read-only", "The number of network interfaces present on this system."),
	bo("IF-MIB", "ifTable", "1.3.6.1.2.1.2.2", "table", "SEQUENCE OF IfEntry", "not-accessible", "A list of interface entries."),
	bo("IF-MIB", "ifEntry", "1.3.6.1.2.1.2.2.1", "entry", "IfEntry", "not-accessible", "An entry containing management information applicable to a particular interface."),
	bo("IF-MIB", "ifIndex", "1.3.6.1.2.1.2.2.1.1", "column", "Integer32", "read-only", "A unique value for each interface."),
	bo("IF-MIB", "ifDescr", "1.3.6.1.2.1.2.2.1.2", "column", "DisplayString", "read-only", "A textual string containing information about the interface."),
	bo("IF-MIB", "ifType", "1.3.6.1.2.1.2.2.1.3", "column", "IANAifType", "read-only", "The type of interface."),
	bo("IF-MIB", "ifMtu", "1.3.6.1.2.1.2.2.1.4", "column", "Integer32", "read-only", "The size of the largest packet that can be sent/received on the interface."),
	bo("IF-MIB", "ifSpeed", "1.3.6.1.2.1.2.2.1.5", "column", "Gauge32", "read-only", "An estimate of the interface's current bandwidth in bits per second."),
	bo("IF-MIB", "ifPhysAddress", "1.3.6.1.2.1.2.2.1.6", "column", "PhysAddress", "read-only", "The interface's address at its protocol sub-layer."),
	bo("IF-MIB", "ifAdminStatus", "1.3.6.1.2.1.2.2.1.7", "column", "Integer32", "read-write", "The desired state of the interface (up=1, down=2, testing=3)."),
	bo("IF-MIB", "ifOperStatus", "1.3.6.1.2.1.2.2.1.8", "column", "Integer32", "read-only", "The current operational state of the interface (up=1, down=2, testing=3)."),
	bo("IF-MIB", "ifLastChange", "1.3.6.1.2.1.2.2.1.9", "column", "TimeTicks", "read-only", "The value of sysUpTime at the time the interface entered its current operational state."),
	bo("IF-MIB", "ifInOctets", "1.3.6.1.2.1.2.2.1.10", "column", "Counter32", "read-only", "The total number of octets received on the interface."),
	bo("IF-MIB", "ifInUcastPkts", "1.3.6.1.2.1.2.2.1.11", "column", "Counter32", "read-only", "The number of packets delivered to a higher-layer protocol."),
	bo("IF-MIB", "ifInErrors", "1.3.6.1.2.1.2.2.1.14", "column", "Counter32", "read-only", "The number of inbound packets that contained errors."),
	bo("IF-MIB", "ifOutOctets", "1.3.6.1.2.1.2.2.1.16", "column", "Counter32", "read-only", "The total number of octets transmitted out of the interface."),
	bo("IF-MIB", "ifOutUcastPkts", "1.3.6.1.2.1.2.2.1.17", "column", "Counter32", "read-only", "The total number of packets that higher-level protocols requested be transmitted."),
	bo("IF-MIB", "ifOutErrors", "1.3.6.1.2.1.2.2.1.20", "column", "Counter32", "read-only", "The number of outbound packets that could not be transmitted because of errors."),
	bo("IF-MIB", "ifXTable", "1.3.6.1.2.1.31.1.1", "table", "SEQUENCE OF IfXEntry", "not-accessible", "A list of interface entries with high-capacity counters."),
	bo("IF-MIB", "ifXEntry", "1.3.6.1.2.1.31.1.1.1", "entry", "IfXEntry", "not-accessible", "An entry containing additional management information applicable to a particular interface."),
	bo("IF-MIB", "ifName", "1.3.6.1.2.1.31.1.1.1.1", "column", "DisplayString", "read-only", "The textual name of the interface."),
	bo("IF-MIB", "ifHCInOctets", "1.3.6.1.2.1.31.1.1.1.6", "column", "Counter64", "read-only", "The total number of octets received on the interface (64-bit)."),
	bo("IF-MIB", "ifHCOutOctets", "1.3.6.1.2.1.31.1.1.1.10", "column", "Counter64", "read-only", "The total number of octets transmitted out of the interface (64-bit)."),
	bo("IF-MIB", "ifHighSpeed", "1.3.6.1.2.1.31.1.1.1.15", "column", "Gauge32", "read-only", "An estimate of the interface's current bandwidth in units of 1,000,000 bits per second."),
	bo("IF-MIB", "ifAlias", "1.3.6.1.2.1.31.1.1.1.18", "column", "DisplayString", "read-write", "A name assigned by a network manager for the interface."),
}

// builtinByName / builtinParsed are derived once at init.
var (
	builtinByName = map[string]snmp.OID{}
	builtinParsed []struct {
		name string
		oid  snmp.OID
	}
)

func init() {
	for _, b := range builtinObjects {
		if oid, err := snmp.ParseOID(b.obj.OID); err == nil {
			builtinByName[b.obj.Name] = oid
			builtinParsed = append(builtinParsed, struct {
				name string
				oid  snmp.OID
			}{b.obj.Name, oid})
		}
	}
	// ifEntry index.
	for i := range builtinObjects {
		if builtinObjects[i].obj.Name == "ifEntry" || builtinObjects[i].obj.Name == "ifXEntry" {
			builtinObjects[i].obj.Index = []string{"ifIndex"}
		}
		if builtinObjects[i].obj.Name == "ifAdminStatus" || builtinObjects[i].obj.Name == "ifOperStatus" {
			builtinObjects[i].obj.Enums = []enumJSON{
				{Name: "up", Value: 1}, {Name: "down", Value: 2}, {Name: "testing", Value: 3},
			}
		}
	}
}

// builtinModules groups built-in objects by module, skipping any module
// the user has loaded for real.
func builtinModules(loaded map[string]bool) []moduleJSON {
	order := []string{"SNMPv2-SMI", "SNMPv2-MIB", "IF-MIB"}
	byModule := map[string][]mibObjectJSON{}
	for _, b := range builtinObjects {
		byModule[b.module] = append(byModule[b.module], b.obj)
	}
	var out []moduleJSON
	for _, name := range order {
		if loaded[name] {
			continue
		}
		out = append(out, moduleJSON{Name: name, Objects: byModule[name]})
	}
	return out
}
