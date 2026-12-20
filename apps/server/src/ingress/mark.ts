import type { IncomingMessage } from "node:http";

// Which requests came through the tunnel ingress listener and passed the Access gate (3.12, D16). The decision is made by
// the SOCKET that accepted the request: only the ingress listener's code calls `markTunnelRequest`, and only after the
// Access JWT verified. A header can never put a request in this map, so a request to neo's main port is never "tunnel",
// whatever it says. The map is keyed by the Node request object, which both the HTTP pipeline and the WebSocket upgrade
// of the main app see unchanged.

export interface GateIdentity {
	subject: string;
	email: string;
}

const passed = new WeakMap<object, GateIdentity>();

export function markTunnelRequest(
	req: IncomingMessage,
	who: GateIdentity,
): void {
	passed.set(req, who);
}

/** The identity the gate verified for this request, or null (not through the ingress listener, or not passed). */
export function tunnelGateOf(req: IncomingMessage): GateIdentity | null {
	return passed.get(req) ?? null;
}

/** `tunnel` only for a request the ingress listener marked; everything else is `main`. */
export function ingressOf(req: IncomingMessage): "main" | "tunnel" {
	return passed.has(req) ? "tunnel" : "main";
}
