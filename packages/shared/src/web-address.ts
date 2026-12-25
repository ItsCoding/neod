import { z } from "zod";
import {
	GatewayLabel,
	RouteAuth,
	RouteAuthChoice,
	RouteSlot,
} from "./gateway.js";
import { DomainName } from "./machines.js";

// The web address of a machine (2b.5): a name under the zone that the gateway proxies to a port of the machine. It lives
// next to the gateway types and not in machines.ts because the gateway's route owner already imports `MachineUuid` from
// there. A machine can have several (each is one gateway route with its own slot).

export const WebPort = z.number().int().min(1).max(65535);

/** At most this many web addresses per machine: it keeps the tab and Caddy's configuration reasonable. */
export const MAX_WEB_ADDRESSES = 10;

export const WebAddress = z.strictObject({
	/** Names this address among the machine's (the slot of its gateway route). */
	slot: RouteSlot,
	label: GatewayLabel,
	port: WebPort,
	scheme: z.enum(["http", "https"]),
	/** Skip the certificate check of an https upstream (a self-signed certificate inside the machine). */
	tlsInsecure: z.boolean(),
	/** Anyone who reaches the name (`none`), or only the neo desktop (`neo`). */
	auth: RouteAuth,
	/** The machine address the route points at (set when the web address was saved). */
	ip: z.string(),
	/** `https://<label>.<sub>.<base>`. */
	url: z.string(),
	/** When the machine now reports another address: the sentence the UI shows. The route is never re-pointed by itself. */
	ipMismatch: z.string().nullable(),
});
export type WebAddress = z.infer<typeof WebAddress>;

/** One entry of the list: the machine's name and its web address. */
export const WebAddressEntry = WebAddress.extend({ name: DomainName });
export type WebAddressEntry = z.infer<typeof WebAddressEntry>;

/**
 * The sentence the server ends a refusal with when the machine's address is the router or a nameserver of this host.
 * The form shows the acknowledgement switch when it sees this text.
 */
export const INFRASTRUCTURE_HINT =
	"If this machine really is that device (Pi-hole, AdGuard Home, OPNsense), confirm it and save again.";

export const WebAddressSetInput = z
	.strictObject({
		name: DomainName,
		/** Absent: a new address is created. Present: that address of the machine is changed (NOT_FOUND if it is not one). */
		slot: RouteSlot.optional(),
		label: GatewayLabel,
		port: WebPort,
		scheme: z.enum(["http", "https"]),
		tlsInsecure: z.boolean(),
		/**
		 * The owner's acknowledgement that this machine really is the router or a DNS server of this host (a Pi-hole or
		 * OPNsense VM): without it such an address is refused, because a guest that claims it could take over the
		 * name. Audit-logged when it is what let the address through.
		 */
		acknowledgeInfrastructure: z.boolean().optional(),
		/** Omitted: the machine keeps its choice (`none` for a new web address). */
		auth: RouteAuthChoice.optional(),
		/** The caller knows that the change lets more people in (guests): the owner's password is asked. */
		widen: z.boolean().optional(),
		opId: z.uuid(),
	})
	.refine((i) => i.scheme === "https" || !i.tlsInsecure, {
		message: "Skipping the certificate check only applies to https",
		path: ["tlsInsecure"],
	});
export type WebAddressSetInput = z.infer<typeof WebAddressSetInput>;

export const WebAddressRemoveInput = z.strictObject({
	name: DomainName,
	slot: RouteSlot,
	opId: z.uuid(),
	/** The owner read what removing an address with the sign-in opens: their password is asked. */
	widen: z.boolean().optional(),
});
export type WebAddressRemoveInput = z.infer<typeof WebAddressRemoveInput>;

export const WebAddressVerifyInput = z.strictObject({
	name: DomainName,
	slot: RouteSlot,
});
export type WebAddressVerifyInput = z.infer<typeof WebAddressVerifyInput>;
