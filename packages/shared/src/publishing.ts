import { z } from "zod";
import {
	GatewayLabel,
	RouteAccess,
	RouteAuth,
	RouteAuthChoice,
	RouteCheck,
	RouteSlot,
} from "./gateway.js";
import { ExistingMachineName } from "./machines.js";
import { ServiceName, ShownStackId, StackName } from "./stack-names.js";
import { EpochMs } from "./terminal.js";

export const DnsLabel = z
	.string()
	.min(1)
	.max(63)
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
export type DnsLabel = z.infer<typeof DnsLabel>;

// 2c's gateway types (1b.2b), under the names this file used while they did not exist yet.
export const InternalLabel = GatewayLabel;
export type InternalLabel = GatewayLabel;
export const StackRouteAccess = RouteAccess;
export type StackRouteAccess = RouteAccess;

// ---- public names (Cloudflare Tunnel) ----

/** The id of a Cloudflare Access identity provider (a UUID in practice; the server checks it against the live list). */
export const IdpId = z.string().min(1).max(100);
export type IdpId = z.infer<typeof IdpId>;

/** Which identity providers one Access application accepts: one to twenty ids. */
export const IdpIds = z.array(IdpId).min(1).max(20);

export const AccessPolicy = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("public") }),
	z.object({
		mode: z.literal("access"),
		emails: z.array(z.email()).min(1).max(50),
		/** The login methods of this name. Absent = follow the default list (Settings > Cloudflare). */
		idpIds: IdpIds.optional(),
	}),
]);
export type AccessPolicy = z.infer<typeof AccessPolicy>;

export const Port = z.number().int().min(1).max(65535);

export const HostnameSpec = z.object({
	label: DnsLabel,
	zone: z
		.string()
		.min(3)
		.max(253)
		.regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/),
	service: ServiceName,
	port: Port,
	access: AccessPolicy,
});
export type HostnameSpec = z.infer<typeof HostnameSpec>;

/** Where a machine's public name points on the machine (the address is pinned by the server when the name is saved). */
const MachineTargetFields = z.object({
	port: Port,
	scheme: z.enum(["http", "https"]),
	/** Skip the certificate check of an https upstream (a self-signed certificate inside the machine). */
	tlsInsecure: z.boolean(),
});
export const MachineTarget = MachineTargetFields.refine(
	(t) => t.scheme === "https" || !t.tlsInsecure,
	{
		message: "Skipping the certificate check only applies to https",
		path: ["tlsInsecure"],
	},
);
export type MachineTarget = z.infer<typeof MachineTarget>;

/** The target of a machine's public name as listed: the pinned address too. */
export const PublicTarget = MachineTargetFields.extend({
	/** The machine address the name was saved with; the name is served only while the machine reports exactly this. */
	host: z.string(),
});
export type PublicTarget = z.infer<typeof PublicTarget>;

/**
 * A public name as the panel shows it. It belongs to a stack (`stack` set, `service` and `port` say where it points) or to a
 * machine (`machine` set; `target` says where it points: the pinned address, port and scheme; `service` is empty and `port`
 * repeats the target's port).
 */
export const PublicHostname = HostnameSpec.extend({
	id: z.string(),
	hostname: z.string(),
	service: z.string().max(63),
	stack: StackName.nullable(),
	machine: ExistingMachineName.nullable(),
	/** The target of a machine's name; null for a stack's name, and for a machine name that has none (it is not served). */
	target: PublicTarget.nullable(),
	/**
	 * Set (and then only) for a machine's name whose machine neo does not know: `stack` and `machine` are both null. Only
	 * Settings > Cloudflare shows such a name, and offers to remove it. Absent for every other name.
	 */
	orphan: z.boolean().optional(),
	enabled: z.boolean(),
	/** Set (to true) for a name behind Cloudflare Access whose app is told who signed in. */
	tellApp: z.boolean().optional(),
	/** With `tellApp`: the audience of the passes for this name (`aud`), which the app is set up with. */
	clientId: z.string().optional(),
	/** With `tellApp`: why the app is not opened at this name for now. */
	held: z.enum(["direct-port", "unconfirmed"]).optional(),
	dns: z.enum(["ok", "missing", "conflict", "pending", "error"]),
	lastCheck: z
		.object({
			at: EpochMs,
			status: z.number().int().nullable(),
			ms: z.number().int().nullable(),
			ok: z.boolean(),
			error: z.string().nullable(),
		})
		.nullable(),
}).refine(
	(h) =>
		h.orphan
			? h.stack === null && h.machine === null
			: (h.stack === null) !== (h.machine === null),
	{
		message:
			"A public name belongs to a stack or to a machine (or, as an orphan, to a machine that is gone), not both or neither",
		path: ["machine"],
	},
);
export type PublicHostname = z.infer<typeof PublicHostname>;

/** One internal name of a stack. `id` is the row id (also the slot of its gateway route). */
export const InternalName = z.object({
	id: RouteSlot,
	enabled: z.boolean(),
	label: InternalLabel,
	service: z.string(),
	port: Port,
	url: z.string(),
	ip: z.string().nullable(),
	access: StackRouteAccess,
	/** Anyone who reaches the name (`none`), or only the neo desktop (`neo`). */
	auth: RouteAuth,
	routeId: z.string().nullable(),
	check: RouteCheck.nullable(),
});
export type InternalName = z.infer<typeof InternalName>;

export const Exposure = z.object({
	gateway: z.boolean(),
	/** The internal names of the stack in creation order; empty when it has none. */
	internal: z.array(InternalName),
	direct: z
		.object({
			enabled: z.boolean(),
			service: z.string(),
			containerPort: Port,
			hostPort: Port,
			url: z.string(),
		})
		.nullable(),
	lanAccess: z.boolean(),
	hostnames: z.array(PublicHostname),
	/**
	 * Why the stack needs a deploy before what was published takes effect (the server's own pending change, set by the
	 * same check that decides it); null when nothing waits. Not set for a stack that was never deployed: everything
	 * waits for its first deploy.
	 */
	pendingDeploy: z.string().nullable(),
});
export type Exposure = z.infer<typeof Exposure>;

// ---- inputs ----

export const InternalAddInput = z.object({
	name: StackName,
	label: InternalLabel,
	service: ServiceName,
	port: Port,
	access: StackRouteAccess.optional(),
	/** Omitted: `none` for a new name. */
	auth: RouteAuthChoice.optional(),
	/** The call may open what another address asks sign-in for (the password is asked). */
	widen: z.boolean().optional(),
});
export type InternalAddInput = z.infer<typeof InternalAddInput>;

/** Every field but the row is optional; one that is omitted keeps its value (an omitted `auth` never widens). */
export const InternalUpdateInput = z.object({
	name: StackName,
	id: RouteSlot,
	enabled: z.boolean().optional(),
	label: InternalLabel.optional(),
	service: ServiceName.optional(),
	port: Port.optional(),
	access: StackRouteAccess.optional(),
	auth: RouteAuthChoice.optional(),
	/** As for a new name. */
	widen: z.boolean().optional(),
});
export type InternalUpdateInput = z.infer<typeof InternalUpdateInput>;

export const InternalRemoveInput = z.object({
	name: StackName,
	id: RouteSlot,
	/** As for a new name. */
	widen: z.boolean().optional(),
});
export type InternalRemoveInput = z.infer<typeof InternalRemoveInput>;

export const SetDirectInput = z.object({
	name: StackName,
	id: ShownStackId,
	enabled: z.boolean(),
	service: ServiceName,
	containerPort: Port,
	hostPort: z.number().int().min(1024).max(65535),
	/** As for a new name. */
	widen: z.boolean().optional(),
});
export type SetDirectInput = z.infer<typeof SetDirectInput>;

export const SetLanAccessInput = z.object({
	name: StackName,
	id: ShownStackId,
	enabled: z.boolean(),
});
export type SetLanAccessInput = z.infer<typeof SetLanAccessInput>;

/**
 * Set to open a public address for anyone beside an address of the same app that asks for sign-in with neod, or to leave
 * a told app a way without a name (`app-login/public-rules.ts`); the password is asked, as for every other such opening.
 */
const Widen = z.boolean().optional();

export const HostnameAddInput = z.object({
	name: StackName,
	spec: HostnameSpec,
	widen: Widen,
});
export type HostnameAddInput = z.infer<typeof HostnameAddInput>;

/**
 * A public name for a machine. It has its own target on the machine (port, scheme, certificate check); the address is the
 * one the machine reports when the name is saved, pinned by the server. Label, zone and access are the rules of
 * `HostnameSpec` (picked, not copied).
 */
export const MachineHostnameAddInput = HostnameSpec.pick({
	label: true,
	zone: true,
	access: true,
}).extend({
	machine: ExistingMachineName,
	target: MachineTarget,
	/**
	 * The owner's acknowledgement that this machine really is the router or a DNS server of this host (a Pi-hole or OPNsense
	 * VM). Per save, and audited when it is what let the address through.
	 */
	acknowledgeInfrastructure: z.boolean().optional(),
	widen: Widen,
});
export type MachineHostnameAddInput = z.infer<typeof MachineHostnameAddInput>;

export const HostnameId = z.string().min(1).max(100);

export const HostnameUpdateInput = z.object({
	id: HostnameId,
	enabled: z.boolean().optional(),
	access: AccessPolicy.optional(),
	service: ServiceName.optional(),
	port: Port.optional(),
	/**
	 * A machine's name only: the new target. Saving it (also with the same fields) pins the machine's current address again
	 * ("save again to follow the new address"). Absent: the target stays as it is.
	 */
	target: MachineTarget.optional(),
	/** With `target`: see `MachineHostnameAddInput`. */
	acknowledgeInfrastructure: z.boolean().optional(),
	/** A name behind Cloudflare Access only: whether the app is told who signed in. Off asks for the password. */
	tellApp: z.boolean().optional(),
	/** With `tellApp`: the owner's word that nothing but neod reaches the app, where neod cannot see that itself. */
	confirmNoOtherWay: z.boolean().optional(),
	widen: Widen,
});
export type HostnameUpdateInput = z.infer<typeof HostnameUpdateInput>;

export const HostnameRemoveInput = z.object({
	id: HostnameId,
	/** To remove a name that tells the app who signed in (the password is asked). */
	widen: Widen,
});
export type HostnameRemoveInput = z.infer<typeof HostnameRemoveInput>;

export const HostnameTestInput = z.object({ id: HostnameId });
export type HostnameTestInput = z.infer<typeof HostnameTestInput>;

export const HostnameTestResult = z.object({
	ok: z.boolean(),
	status: z.number().int().nullable(),
	ms: z.number().int().nullable(),
	error: z.string().nullable(),
	/** Set (to true) when the answer sends the visitor to Cloudflare's sign-in. */
	accessSignIn: z.boolean().optional(),
});
export type HostnameTestResult = z.infer<typeof HostnameTestResult>;
