import type { ToolRisk } from "@neo/shared";
import { z } from "zod";
import { namesOtherBox } from "./machines.js";
import { isRecord } from "./owner-calls.js";

// `publishing_set` (A3c): one tool, two classes. Private publishing (an internal name, LAN or Tailscale access, a direct LAN
// port, a machine's web address) is a safe change; so is switching a stack's LAN access OFF. Switching LAN access ON (the
// stack's containers reach the home network) is always-ask. Anything that could be served over Cloudflare (a public hostname, an Access
// policy, a tunnel route) is always-ask. The class comes from the INPUT, and it is decided by an allow-list, not a block-list:
// a call is safe only when its action is a private one AND every field it carries is one that action knows AND the values that
// matter are the private ones. Everything else, including input of a shape nobody foresaw, is always-ask.

/** Actions that change private exposure only. */
export const PRIVATE_ACTIONS = [
	"stack_internal_add",
	"stack_internal_update",
	"stack_internal_remove",
	"stack_direct",
	"stack_lan_access",
	"machine_web_address_set",
	"machine_web_address_remove",
] as const;

/** Actions that add, change or remove a public (Cloudflare) name of a stack or machine. */
export const CLOUDFLARE_ACTIONS = [
	"stack_hostname_add",
	"stack_hostname_update",
	"stack_hostname_remove",
	"machine_hostname_add",
	"machine_hostname_update",
	"machine_hostname_remove",
] as const;

export type PrivateAction = (typeof PRIVATE_ACTIONS)[number];
export type CloudflareAction = (typeof CLOUDFLARE_ACTIONS)[number];

/** The fields each private action knows. A key outside this list (with a value) makes the call always-ask. */
export const PRIVATE_FIELDS: Record<PrivateAction, ReadonlySet<string>> = {
	stack_internal_add: new Set([
		"action",
		"name",
		"label",
		"service",
		"port",
		"access",
		"auth",
	]),
	stack_internal_update: new Set([
		"action",
		"name",
		"id",
		"enabled",
		"label",
		"service",
		"port",
		"access",
		"auth",
	]),
	stack_internal_remove: new Set(["action", "name", "id"]),
	stack_direct: new Set([
		"action",
		"name",
		"enabled",
		"service",
		"containerPort",
		"hostPort",
		"box",
	]),
	stack_lan_access: new Set(["action", "name", "enabled", "box"]),
	machine_web_address_set: new Set([
		"action",
		"name",
		"slot",
		"label",
		"port",
		"scheme",
		"tlsInsecure",
		"auth",
	]),
	machine_web_address_remove: new Set(["action", "name", "slot"]),
};

const isPrivateAction = (action: unknown): action is PrivateAction =>
	typeof action === "string" &&
	Object.hasOwn(PRIVATE_FIELDS, action) &&
	(PRIVATE_ACTIONS as readonly string[]).includes(action);

/** The two access levels a private name may have; `any` and address lists (which may include public ranges) are not private. */
const PRIVATE_ACCESS = new Set(["lan", "tailnet"]);
const AUTHS = new Set(["neo", "none"]);

/**
 * The class of a `publishing_set` call, from the raw input. Safe only for a known private action whose every defined field is
 * known to that action, with `access` (when given) exactly `lan` or `tailnet` and `auth` (when given) exactly `neo` or `none`.
 * Not an object, no action, an unknown action, a Cloudflare action, a field that action does not know (a hostname, zone, access
 * policy, tunnel or target; the same fields under another spelling), a value of an unexpected kind, or anything that throws while
 * being read: always-ask. A key whose value is `undefined` counts as absent (JSON has no such value).
 */
export function publishingRisk(input: unknown): ToolRisk {
	try {
		if (!isRecord(input)) return "always";
		const action = input.action;
		if (!isPrivateAction(action)) return "always";
		const known = PRIVATE_FIELDS[action];
		for (const key of Object.keys(input)) {
			if (input[key] === undefined) continue;
			if (!known.has(key)) return "always";
		}
		const { access, auth } = input;
		if (access !== undefined && !PRIVATE_ACCESS.has(access as string))
			return "always";
		if (typeof access === "object" && access !== null) return "always";
		if (auth !== undefined && !AUTHS.has(auth as string)) return "always";
		// LAN access is not publishing: it lets the stack's containers reach the home network (the NAS, the router). Switching it
		// off only closes that, so it is the one safe value; switching it on, or anything else (missing, odd), asks.
		if (action === "stack_lan_access" && input.enabled !== false)
			return "always";
		// on another box the owner is asked, as for every change there
		return namesOtherBox(input.box as string | undefined) ? "control" : "safe";
	} catch {
		return "always";
	}
}

const AccessPolicyInput = z.looseObject({
	mode: z.enum(["public", "access"]),
	emails: z.array(z.string().max(200)).max(50).optional(),
	idpIds: z.array(z.string().max(100)).max(20).optional(),
});

const MachineTargetInput = z.looseObject({
	port: z.number().int().min(1).max(65535),
	scheme: z.enum(["http", "https"]),
	tlsInsecure: z.boolean(),
});

/**
 * What the model sends. Loose on purpose: a field nobody declared still reaches the class function (and makes the call
 * always-ask) instead of being dropped on the way.
 */
export const PublishingInput = z.looseObject({
	action: z.enum([...PRIVATE_ACTIONS, ...CLOUDFLARE_ACTIONS]),
	name: z.string().max(100).optional(),
	id: z.string().max(100).optional(),
	slot: z.string().max(16).optional(),
	label: z.string().max(63).optional(),
	service: z.string().max(63).optional(),
	port: z.number().int().optional(),
	containerPort: z.number().int().optional(),
	hostPort: z.number().int().optional(),
	scheme: z.enum(["http", "https"]).optional(),
	tlsInsecure: z.boolean().optional(),
	enabled: z.boolean().optional(),
	auth: z.enum(["neo", "none"]).optional(),
	access: z.enum(["lan", "tailnet"]).optional(),
	// Cloudflare only:
	zone: z.string().max(253).optional(),
	policy: AccessPolicyInput.optional(),
	target: MachineTargetInput.optional(),
	// stack_direct and stack_lan_access of an app on another box:
	box: z.string().min(1).max(64).optional(),
});
export type PublishingInput = z.infer<typeof PublishingInput>;

/** The defined fields of a call that its action does not know (for the refusal text). */
export function unknownFields(input: PublishingInput): string[] {
	const action = input.action;
	if (!isPrivateAction(action)) return [];
	const known = PRIVATE_FIELDS[action];
	return Object.keys(input).filter(
		(key) =>
			(input as Record<string, unknown>)[key] !== undefined && !known.has(key),
	);
}
