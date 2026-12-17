import net from "node:net"
import { run } from "./app"

// Raise Happy Eyeballs per-family attempt timeout so dual-stack Sony auth
// endpoints (e.g. ca.account.sony.com) do not abort IPv4 handshakes above
// Node's 250ms default on higher-RTT links or ULA-only IPv6 LANs.
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  net.setDefaultAutoSelectFamilyAttemptTimeout(2000)
}

run()
