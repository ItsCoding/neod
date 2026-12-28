import { randomUUID } from "node:crypto";
import {
	AccentId,
	AppOverride,
	AppRef,
	DesktopAppTitle,
	DesktopAppUrl,
	DockPrefs,
	GatewayLabel,
	HostnameAddInput,
	HostnameRemoveInput,
	HostnameUpdateInput,
	IconRef,
	InternalAddInput,
	type InternalName,
	InternalRemoveInput,
	InternalUpdateInput,
	kernelHoldText,
	MachineHostnameAddInput,
	newerKernelNote,
	Placement,
	SECURITY_KERNEL_HOW,
	SetDirectInput,
	SetLanAccessInput,
	SnappingPrefs,
	securityKernelNote,
	WallpaperPresetId,
	WebAddressRemoveInput,
	WebAddressSetInput,
} from "@neo/shared";
import { z } from "zod";
import {
	type ToolCtx,
	ToolFailure,
	type ToolModule,
	type ToolResult,
} from "../registry.js";
import { assertStackBox } from "./docker.js";
import { asFailure, asOwner } from "./owner-calls.js";
import {
	CLOUDFLARE_ACTIONS,
	PRIVATE_ACTIONS,
	PublishingInput,
	publishingRisk,
	unknownFields,
} from "./publishing-risk.js";

// The settings tools (spec 5, A3c). What the Assistant may CHANGE is the short list in `SETTINGS_WRITE_TOOLS`: the desktop's
// preferences, shortcuts and Overview, the owner's custom apps, and publishing (private as a safe change, anything that could
// be served over Cloudflare as an always-ask change, by the input: `publishing-risk.ts`). Network, storage and NAS mounts,
// gateway and DNS, Cloudflare account and tunnel, updates, backups, SSH keys and known hosts, TOTP and API tokens have NO write
// tool; `settings_get` only shows them, with every secret left out. Every call goes through the owner's session and the existing
// routers, so the guards and the feature switches of those routers apply.

/** The tools of this module that read and the ones that change something, by name (a test holds the module to this list). */
export const SETTINGS_READ_TOOLS = ["settings_get", "publishing_get"] as const;
export const SETTINGS_WRITE_TOOLS = [
	"desktop_prefs_set",
	"desktop_layout_set",
	"custom_app_add",
	"custom_app_edit",
	"custom_app_remove",
	"publishing_set",
] as const;

// ---- masking ----

/** Keys whose value is never shown, whatever it holds. `*Set` and `*Valid` flags are not secrets. */
const SECRET_KEY =
	/(secret|passw|passphrase|private|credential|api.?key|authurl|otpauth|recovery(?!.*remaining)|token(?!set|valid)|cookie|bearer|last4)/i;
/** Values that look like a secret wherever they sit (a PEM block, an OTP URI, an Anthropic or similar key). */
const SECRET_VALUE =
	/-----BEGIN [A-Z ]*-----|otpauth:\/\/|\bsk-[A-Za-z0-9_-]{16,}|\b[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{16,}\b/;
export const MASKED = "[hidden]";

/** A copy of `value` in which every secret-looking key and value is replaced by `[hidden]`. Depth-bounded. */
export function maskSecrets(value: unknown, depth = 0): unknown {
	if (depth > 12) return MASKED;
	if (typeof value === "string")
		return SECRET_VALUE.test(value) ? MASKED : value;
	if (Array.isArray(value))
		return value.map((item) => maskSecrets(item, depth + 1));
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value))
			out[key] = SECRET_KEY.test(key) ? MASKED : maskSecrets(item, depth + 1);
		return out;
	}
	return value;
}

// ---- the read-only summaries ----

type Caller = ToolCtx["caller"];
type Summary = (caller: Caller, appLogin: boolean) => Promise<unknown>;

const SECTIONS = [
	"desktop",
	"network",
	"storage",
	"cloudflare",
	"gateway",
	"updates",
	"backups",
	"security",
] as const;
type Section = (typeof SECTIONS)[number];

const summaries: Record<Section, Summary> = {
	async desktop(caller, appLogin) {
		const [prefs, apps] = await Promise.all([
			caller.desktop.prefs.get(),
			caller.desktop.apps.list(),
		]);
		return {
			prefs,
			customApps: apps.map((app) => ({
				id: app.id,
				title: app.title,
				url: app.url,
				icon: app.icon,
				route: app.route && {
					...(appLogin && { routeId: app.route.routeId }),
					label: app.route.label,
					origin: app.route.origin,
					auth: app.route.auth,
					access: app.route.access,
					address: `${app.route.scheme}://${app.route.ip}:${app.route.port}`,
					disabled: app.route.disabled,
				},
			})),
		};
	},
	async network(caller) {
		const [tailscale, dns] = await Promise.all([
			caller.network.tailscale.status(),
			caller.network.dns.status(),
		]);
		return {
			tailscale: {
				installed: tailscale.installed,
				backend: tailscale.backend,
				ipv4: tailscale.ipv4,
				dnsName: tailscale.dnsName,
				tailnet: tailscale.tailnet,
				version: tailscale.version,
				acceptRoutes: tailscale.acceptRoutes,
				health: tailscale.health,
			},
			dns: {
				tailscale: dns.tailscale,
				lan: dns.lan,
				lanSettings: dns.lanSettings,
			},
		};
	},
	async storage(caller) {
		const mounts = await caller.storage.mounts.list();
		return mounts.map((mount) => ({
			name: mount.spec.name,
			server: mount.spec.server,
			export: mount.spec.export,
			version: mount.spec.version,
			readOnly: mount.spec.readOnly,
			purposes: mount.purposes,
			state: mount.status.state,
			message: mount.status.message,
			freeBytes: mount.status.freeBytes,
			sizeBytes: mount.status.sizeBytes,
		}));
	},
	async cloudflare(caller) {
		const [status, hostnames] = await Promise.all([
			caller.cloudflare.status(),
			caller.cloudflare.hostnames(),
		]);
		return {
			configured: status.configured,
			tokenSet: status.token !== null,
			tokenValid: status.token?.valid ?? null,
			scopes: status.token?.scopes ?? [],
			account: status.account?.name ?? null,
			zones: status.zones,
			tunnel: status.tunnel && {
				name: status.tunnel.name,
				state: status.tunnel.state,
				connections: status.tunnel.connections,
				since: status.tunnel.since,
				version: status.tunnel.version,
			},
			access: {
				teamDomain: status.access.teamDomain,
				defaultEmails: status.access.defaultEmails,
				sessionDuration: status.access.sessionDuration,
				defaultIdpIds: status.access.idps.defaultIds,
			},
			panel: { hostname: status.panel.hostname, enabled: status.panel.enabled },
			publicNames: hostnames.map((h) => ({
				id: h.id,
				hostname: h.hostname,
				stack: h.stack,
				machine: h.machine,
				enabled: h.enabled,
				access: h.access.mode,
				dns: h.dns,
			})),
		};
	},
	async gateway(caller) {
		const status = await caller.network.gateway.status();
		return {
			configured: status.configured,
			names: status.names,
			panelUrl: status.panelUrl,
			issuer: status.issuer,
			acmeCa: status.acmeCa,
			caddy: status.caddy,
			certificate: status.certificate,
			tokenSet: status.token.set,
			zone: status.token.zone,
			verifiedAt: status.token.verifiedAt,
			listen: status.listen,
			locked: status.locked,
		};
	},
	async updates(caller) {
		const [apt, defaults, items, neo] = await Promise.all([
			caller.updates.apt.status(),
			caller.autoUpdate.defaults(),
			caller.autoUpdate.items(),
			caller.neoUpdate.get(),
		]);
		const itemsPerMode = { off: 0, notify: 0, auto: 0 };
		for (const item of items.items) itemsPerMode[item.effective.mode] += 1;
		return {
			apt: {
				available: apt.available,
				running: apt.running?.kind ?? null,
				// while the kernel holds reboots, none is advised: the reason is in `kernelHold` instead
				rebootRequired: apt.reboot.required && !apt.kernelHold,
				rebootPackages: apt.reboot.packages,
				kernelHold: apt.kernelHold ? kernelHoldText(apt.kernelHold) : null,
				lastCheck: apt.lastCheck && {
					checkedAt: apt.lastCheck.checkedAt,
					upgradable: apt.lastCheck.packages.length,
					keptBack: apt.lastCheck.keptBack.length,
					// neither is among the upgradable packages: without these "nothing to upgrade" would read as up to date
					// a held one carries the reason, and nothing is to be promised for it
					securityKernel: securityKernelNote(
						apt.lastCheck.packages,
						apt.lastCheck.kernels,
					),
					howASecurityKernelGetsIn: apt.lastCheck.kernels?.some(
						(k) => k.held === null,
					)
						? SECURITY_KERNEL_HOW
						: null,
					newerKernel: newerKernelNote(apt.lastCheck.manualKernels),
				},
				lastCheckError: apt.lastCheckError,
				securityUpdates: {
					enabled: apt.securityUpdates.enabled,
					byNeo: apt.securityUpdates.byNeo,
					installed: apt.securityUpdates.installed,
				},
			},
			// What updates by itself (Maintenance > Auto-update): the defaults, and how many items run in each mode.
			autoUpdate: {
				defaults: {
					mode: defaults.mode,
					schedule: defaults.schedule,
					windowMinutes: defaults.windowMinutes,
					allowRestart: defaults.allowRestart,
					allowReboot: defaults.allowReboot,
					hostScope: defaults.hostScope,
				},
				itemsPerMode,
			},
			neo: {
				runningVersion: neo.runningVersion,
				available: neo.available,
				rollbackTo: neo.rollback?.version ?? null,
				pendingUpload: neo.pending !== null,
				last: neo.last && {
					kind: neo.last.kind,
					state: neo.last.state,
					fromVersion: neo.last.fromVersion,
					toVersion: neo.last.toVersion,
					message: neo.last.message,
					finishedAt: neo.last.finishedAt,
				},
			},
		};
	},
	async backups(caller) {
		const defaults = await caller.backups.defaults.get();
		return {
			schedule: { at: defaults.at, days: defaults.days },
			target: defaults.target,
			encryptFirmware: defaults.encryptFirmware,
			retention: defaults.retention,
		};
	},
	async security(caller) {
		const [keys, hosts, totp] = await Promise.all([
			caller.sshKeys.list(),
			caller.knownHosts.list(),
			caller.totp.status(),
		]);
		return {
			sshKeys: keys.map((key) => ({
				name: key.name,
				type: key.type,
				fingerprint: key.fingerprint,
				isDefault: key.isDefault,
				lastUsedAt: key.lastUsedAt,
			})),
			knownHosts: hosts.map((host) => ({
				host: host.host,
				port: host.port,
				keyType: host.keyType,
				fingerprint: host.fingerprint,
			})),
			totp: {
				enabled: totp.enabled,
				recoveryCodesRemaining: totp.recoveryCodesRemaining,
			},
		};
	},
};

/** A section that cannot be read (its feature is off, a service is down) shows as that, not as a failure of the whole call. */
async function readSection(
	caller: Caller,
	section: Section,
	appLogin: boolean,
): Promise<unknown> {
	try {
		return await summaries[section](caller, appLogin);
	} catch (error) {
		const failure = asFailure(error);
		return {
			unavailable:
				failure instanceof ToolFailure
					? failure.message
					: "This could not be read.",
		};
	}
}

/** The longest summary text returned. */
const MAX_SUMMARY_CHARS = 24_000;

// ---- inputs of the desktop and custom-app tools ----

const DockPatch = DockPrefs.extend({
	magnification: DockPrefs.shape.magnification.partial(),
}).partial();

const DesktopPrefsPatch = z.strictObject({
	dock: DockPatch.optional(),
	wallpaper: z
		.strictObject({
			preset: WallpaperPresetId,
		})
		.optional()
		.describe(
			"One of the ready-made wallpapers (an uploaded picture cannot be set here).",
		),
	accent: AccentId.optional(),
	animations: z.enum(["full", "reduced", "off"]).optional(),
	// The stored preferences still hold two retired settings (see `SnappingPrefs`); the tool must not say it saved one.
	snapping: z
		.strictObject(
			{ enabled: SnappingPrefs.shape.enabled.optional() },
			{
				error: (issue) =>
					issue.code === "unrecognized_keys"
						? "Only enabled can be set. The quarters switch and the snap distance are gone: quarters are always offered."
						: undefined,
			},
		)
		.optional()
		.describe(
			"Window snapping on or off. There is no quarters switch and no snap distance any more.",
		),
	startApp: z
		.enum(["home", "last"])
		.optional()
		.describe(
			"Open at start: the Overview (home), or the app used last (last), when neod is opened without a page address.",
		),
});

// The lists are the preferences' own schemas (picked, not copied), so the tool accepts exactly what the preferences hold.
const DesktopLayoutPatch = z.strictObject({
	dock: Placement.shape.dock.optional().describe("The whole Dock, in order."),
	desktop: Placement.shape.desktop.optional(),
	drawerOrder: Placement.shape.drawer.shape.order.optional(),
	folders: Placement.shape.drawer.shape.folders.optional(),
	overrides: z
		.record(AppRef, AppOverride)
		.optional()
		.describe(
			"Per app: title, icon, hidden, openIn. Replaces the override of each app named.",
		),
	clearOverrides: z.array(AppRef).max(256).optional(),
});

/**
 * The route of a custom app as the tool takes it: LAN or Tailscale access only (never open to everybody or to an address list),
 * and no sign-in with neod, which `app_signin_on` switches on and only the owner takes off.
 */
const AppRouteInput = z.strictObject({
	label: GatewayLabel.describe("The name under the gateway zone."),
	auth: z
		.enum(["neo", "none"])
		.describe(
			"neo: only the neod desktop may open it. none: anyone who reaches the name.",
		),
	access: z.enum(["lan", "tailnet"]).default("lan"),
	tlsInsecure: z.boolean().default(false),
});

const routeOf = (route: z.infer<typeof AppRouteInput>) => ({
	label: route.label,
	auth: route.auth,
	access: { kind: route.access } as const,
	tlsInsecure: route.tlsInsecure,
});

// ---- publishing ----

type Publishing = z.infer<typeof PublishingInput>;

/** `path: message` of the first problem a shared schema finds, as a short sentence for the model. */
function problem(error: z.ZodError): ToolFailure {
	const issue = error.issues[0];
	const where = issue?.path.join(".");
	return new ToolFailure(
		`${where ? `${where}: ` : ""}${issue?.message ?? "That input is not valid."}`,
	);
}

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value);
	if (!result.success) throw problem(result.error);
	return result.data;
}

const policyOf = (policy: Publishing["policy"]) =>
	policy === undefined
		? undefined
		: policy.mode === "public"
			? ({ mode: "public" } as const)
			: {
					mode: "access" as const,
					emails: policy.emails ?? [],
					...(policy.idpIds === undefined ? {} : { idpIds: policy.idpIds }),
				};

/**
 * What the owner needs to know after an internal name was saved, that the sentence alone would hide: a name that waits
 * for a deploy is not served until the stack is deployed (nothing else, toggling it included, puts it there), and a
 * `lan` name matches only clients that reach neo from the LAN network. A name whose service has no address on
 * neo-proxy is the name's own wait. The server's `pendingDeploy` is one reason per stack, the latest write, so it can
 * be about another name: it is reported as the stack's change, never as this name's.
 */
function nameNotes(
	name: InternalName | undefined,
	pendingDeploy: string | null,
): string {
	if (!name?.enabled) return "";
	const notes: string[] = [];
	if (name.ip === null)
		notes.push(
			`${name.label} answers only after the stack is deployed (stack_deploy).`,
		);
	else if (pendingDeploy !== null)
		// one pending change per stack, the latest reason: it may be about another name, so it is the stack's fact
		notes.push(
			`The stack has a change waiting for a deploy (stack_deploy): ${pendingDeploy}.`,
		);
	if (name.access.kind === "lan")
		notes.push(
			`lan means only clients on the host's LAN network: a device that reaches neod over Tailscale does not match and gets a 403 page that says so. Use access tailnet for those (this tool cannot set any; the owner can, in the stack's Publishing tab).`,
		);
	return notes.length > 0 ? ` ${notes.join(" ")}` : "";
}

/** Runs one publishing action through the routers; returns the sentence for the model. */
async function publish(ctx: ToolCtx, input: Publishing): Promise<string> {
	const unknown = unknownFields(input);
	if (unknown.length > 0)
		throw new ToolFailure(
			`These fields do not belong to ${input.action}: ${unknown.join(", ")}.`,
		);
	const { caller } = ctx;
	const need = <T>(value: T | undefined, field: string): T => {
		if (value === undefined)
			throw new ToolFailure(`${input.action} needs ${field}.`);
		return value;
	};
	const name = () => need(input.name, "name");
	const id = () => need(input.id, "id");
	const access =
		input.access === undefined ? undefined : ({ kind: input.access } as const);
	switch (input.action) {
		case "stack_internal_add": {
			const body = parsed(InternalAddInput, {
				name: name(),
				label: need(input.label, "label"),
				service: need(input.service, "service"),
				port: need(input.port, "port"),
				// LAN-only unless Tailscale is asked for: tighter than the page, which starts a new name open to the whole listener
				access: access ?? { kind: "lan" },
				...(input.auth === undefined ? {} : { auth: input.auth }),
			});
			const after = await asOwner(ctx, () =>
				caller.stacks.publishing.addInternal(body),
			);
			return `Added the internal name ${body.label} to stack ${body.name} (${body.access?.kind} only).${nameNotes(
				after.internal.find((n) => n.label === body.label),
				after.pendingDeploy,
			)}`;
		}
		case "stack_internal_update": {
			const body = parsed(InternalUpdateInput, {
				name: name(),
				id: id(),
				...(input.enabled === undefined ? {} : { enabled: input.enabled }),
				...(input.label === undefined ? {} : { label: input.label }),
				...(input.service === undefined ? {} : { service: input.service }),
				...(input.port === undefined ? {} : { port: input.port }),
				...(access === undefined ? {} : { access }),
				...(input.auth === undefined ? {} : { auth: input.auth }),
			});
			const after = await asOwner(ctx, () =>
				caller.stacks.publishing.updateInternal(body),
			);
			const changed = after.internal.find((n) => n.id === body.id);
			return `Changed the internal name ${changed?.label ?? body.id} of stack ${body.name}.${nameNotes(changed, after.pendingDeploy)}`;
		}
		case "stack_internal_remove": {
			const body = parsed(InternalRemoveInput, { name: name(), id: id() });
			// the label is read first: once the row is gone, nothing says which name the id was
			const before = await asOwner(ctx, () =>
				caller.stacks.publishing.get({ name: body.name }),
			);
			const label = before.internal.find((n) => n.id === body.id)?.label;
			await asOwner(ctx, () => caller.stacks.publishing.removeInternal(body));
			return `Removed the internal name ${label ?? body.id} of stack ${body.name}.`;
		}
		case "stack_direct": {
			await assertStackBox(ctx, name(), input.box);
			const body = parsed(SetDirectInput, {
				name: name(),
				enabled: need(input.enabled, "enabled"),
				service: need(input.service, "service"),
				containerPort: need(input.containerPort, "containerPort"),
				hostPort: need(input.hostPort, "hostPort"),
			});
			await asOwner(ctx, () => caller.stacks.publishing.setDirect(body));
			return `Direct LAN port ${body.hostPort} of stack ${body.name} is ${body.enabled ? "on" : "off"}.`;
		}
		case "stack_lan_access": {
			await assertStackBox(ctx, name(), input.box);
			const body = parsed(SetLanAccessInput, {
				name: name(),
				enabled: need(input.enabled, "enabled"),
			});
			await asOwner(ctx, () => caller.stacks.publishing.setLanAccess(body));
			return `LAN access of stack ${body.name} is ${body.enabled ? "on" : "off"}.`;
		}
		case "machine_web_address_set": {
			const body = parsed(WebAddressSetInput, {
				name: name(),
				...(input.slot === undefined ? {} : { slot: input.slot }),
				label: need(input.label, "label"),
				port: need(input.port, "port"),
				scheme: input.scheme ?? "http",
				tlsInsecure: input.tlsInsecure ?? false,
				...(input.auth === undefined ? {} : { auth: input.auth }),
				// never `acknowledgeInfrastructure`: that is the owner's word, not the Assistant's
				opId: randomUUID(),
			});
			await asOwner(ctx, () => caller.machines.webAddress.set(body));
			return `Set the web address ${body.label} of machine ${body.name}.`;
		}
		case "machine_web_address_remove": {
			const body = parsed(WebAddressRemoveInput, {
				name: name(),
				slot: need(input.slot, "slot"),
				opId: randomUUID(),
			});
			await asOwner(ctx, () => caller.machines.webAddress.remove(body));
			return `Removed the web address ${body.slot} of machine ${body.name}.`;
		}
		// ---- Cloudflare (always asks) ----
		case "stack_hostname_add": {
			const body = parsed(HostnameAddInput, {
				name: name(),
				spec: {
					label: need(input.label, "label"),
					zone: need(input.zone, "zone"),
					service: need(input.service, "service"),
					port: need(input.port, "port"),
					access: policyOf(need(input.policy, "policy")),
				},
			});
			await asOwner(ctx, () => caller.stacks.publishing.hostnames.add(body));
			return `Added the public name ${body.spec.label}.${body.spec.zone} to stack ${body.name}.`;
		}
		case "stack_hostname_update": {
			const body = parsed(HostnameUpdateInput, {
				id: id(),
				...(input.enabled === undefined ? {} : { enabled: input.enabled }),
				...(input.policy === undefined
					? {}
					: { access: policyOf(input.policy) }),
				...(input.service === undefined ? {} : { service: input.service }),
				...(input.port === undefined ? {} : { port: input.port }),
			});
			await asOwner(ctx, () => caller.stacks.publishing.hostnames.update(body));
			return `Changed the public name ${body.id}.`;
		}
		case "stack_hostname_remove": {
			const body = parsed(HostnameRemoveInput, { id: id() });
			await asOwner(ctx, () => caller.stacks.publishing.hostnames.remove(body));
			return `Removed the public name ${body.id}.`;
		}
		case "machine_hostname_add": {
			const body = parsed(MachineHostnameAddInput, {
				machine: name(),
				label: need(input.label, "label"),
				zone: need(input.zone, "zone"),
				access: policyOf(need(input.policy, "policy")),
				target: need(input.target, "target"),
			});
			await asOwner(ctx, () => caller.machines.hostnames.add(body));
			return `Added the public name ${body.label}.${body.zone} to machine ${body.machine}.`;
		}
		case "machine_hostname_update": {
			const body = parsed(HostnameUpdateInput, {
				id: id(),
				...(input.enabled === undefined ? {} : { enabled: input.enabled }),
				...(input.policy === undefined
					? {}
					: { access: policyOf(input.policy) }),
				...(input.target === undefined ? {} : { target: input.target }),
			});
			await asOwner(ctx, () => caller.machines.hostnames.update(body));
			return `Changed the public name ${body.id}.`;
		}
		case "machine_hostname_remove": {
			const body = parsed(HostnameRemoveInput, { id: id() });
			await asOwner(ctx, () => caller.machines.hostnames.remove(body));
			return `Removed the public name ${body.id}.`;
		}
	}
}

/** What the exposure of a stack or machine is now, for `publishing_get` (no secret in any of it). */
async function exposureOf(
	ctx: ToolCtx,
	input: { stack?: string; machine?: string },
	appLogin: boolean,
): Promise<unknown> {
	const { caller } = ctx;
	if ((input.stack === undefined) === (input.machine === undefined))
		throw new ToolFailure("Give either stack or machine.");
	if (input.stack !== undefined) {
		const stack = input.stack;
		const view = await asOwner(ctx, () =>
			caller.stacks.publishing.get({ name: stack }),
		);
		return {
			stack,
			internalNames: view.internal.map((n) => ({
				id: n.id,
				label: n.label,
				enabled: n.enabled,
				service: n.service,
				port: n.port,
				url: n.url,
				access: n.access,
				auth: n.auth,
				...(appLogin && { routeId: n.routeId }),
			})),
			direct: view.direct,
			lanAccess: view.lanAccess,
			publicNames: view.hostnames.map((h) => ({
				id: h.id,
				hostname: h.hostname,
				enabled: h.enabled,
				access: h.access.mode,
			})),
		};
	}
	const machine = input.machine as string;
	const [addresses, names] = await Promise.all([
		asOwner(ctx, () => caller.machines.webAddress.get({ name: machine })),
		asOwner(ctx, () => caller.machines.hostnames.list({ name: machine })),
	]);
	// the id app_signin_on takes: a web address does not carry it, the desktop's list of addresses does
	const services = appLogin
		? await asOwner(ctx, () => caller.desktop.services.list()).catch(() => [])
		: [];
	return {
		machine,
		webAddresses: addresses.map((a) => ({
			slot: a.slot,
			label: a.label,
			port: a.port,
			scheme: a.scheme,
			auth: a.auth,
			url: a.url,
			ipMismatch: a.ipMismatch,
			...(appLogin && {
				routeId: services.find((s) => s.origin === a.url)?.routeId ?? null,
			}),
		})),
		publicNames: names.map((h) => ({
			id: h.id,
			hostname: h.hostname,
			enabled: h.enabled,
			access: h.access.mode,
			target: h.target,
		})),
	};
}

const json = (value: unknown): string =>
	JSON.stringify(maskSecrets(value), null, 1);

export const settingsTools: ToolModule = (registry, deps) => {
	registry.registerTool({
		name: "settings_get",
		shows: "pairs",
		description:
			"Read-only view of the owner's settings: desktop (preferences, Dock, shortcuts, custom apps), network (Tailscale, DNS), storage (NAS mounts), cloudflare (token state, tunnel, public names), gateway, updates (apt, images, neod), backups (defaults) and security (SSH keys, known hosts, two-factor state). Secrets are never shown. Omit section for all of them. Only the desktop, custom apps and publishing can be changed with tools.",
		risk: "read",
		input: z.object({ section: z.enum(SECTIONS).optional() }),
		async execute(input, ctx): Promise<ToolResult> {
			const wanted = input.section ? [input.section] : [...SECTIONS];
			const out: Record<string, unknown> = {};
			for (const section of wanted) {
				if (ctx.signal.aborted) throw new ToolFailure("The run was stopped.");
				out[section] = await readSection(
					ctx.caller,
					section,
					Boolean(deps.appLogin),
				);
			}
			const text = json(out);
			return {
				text:
					text.length > MAX_SUMMARY_CHARS
						? `${text.slice(0, MAX_SUMMARY_CHARS)}\n(cut; ask for one section)`
						: text,
			};
		},
	});

	registry.registerTool({
		name: "desktop_prefs_set",
		shows: "pairs",
		description:
			"Change the owner's desktop preferences: Dock (position, size, magnification, auto-hide), a ready-made wallpaper, accent colour, animations, window snapping, Open at start. Only the fields given change.",
		risk: "safe",
		input: DesktopPrefsPatch,
		async execute(input, ctx): Promise<ToolResult> {
			const before = await asOwner(ctx, () => ctx.caller.desktop.prefs.get());
			const next = {
				...before,
				...(input.accent === undefined ? {} : { accent: input.accent }),
				...(input.animations === undefined
					? {}
					: { animations: input.animations }),
				...(input.startApp === undefined ? {} : { startApp: input.startApp }),
				...(input.wallpaper === undefined
					? {}
					: {
							wallpaper: {
								kind: "preset" as const,
								id: input.wallpaper.preset,
							},
						}),
				...(input.snapping === undefined
					? {}
					: { snapping: { ...before.snapping, ...input.snapping } }),
				...(input.dock === undefined
					? {}
					: {
							dock: {
								...before.dock,
								...input.dock,
								magnification: {
									...before.dock.magnification,
									...input.dock.magnification,
								},
							},
						}),
			};
			await asOwner(ctx, () => ctx.caller.desktop.prefs.set(next));
			return { text: "The desktop preferences are saved." };
		},
	});

	registry.registerTool({
		name: "desktop_layout_set",
		shows: "pairs",
		description:
			"Change the desktop's shortcuts: which apps are in the Dock (a list of refs like builtin:machines, svc:<id>, app:<id>), icons on the desktop (ref, col, row), the order and folders of the app drawer, and per-app overrides (title, icon, hidden). The Overview is the app builtin:home. Lists replace the whole list, so read settings_get desktop first.",
		risk: "safe",
		input: DesktopLayoutPatch,
		async execute(input, ctx): Promise<ToolResult> {
			const before = await asOwner(ctx, () => ctx.caller.desktop.prefs.get());
			const overrides = { ...before.overrides };
			for (const ref of input.clearOverrides ?? []) delete overrides[ref];
			Object.assign(overrides, input.overrides ?? {});
			const next = {
				...before,
				placement: {
					dock: input.dock ?? before.placement.dock,
					desktop: input.desktop ?? before.placement.desktop,
					drawer: {
						order: input.drawerOrder ?? before.placement.drawer.order,
						folders: input.folders ?? before.placement.drawer.folders,
					},
				},
				overrides,
			};
			await asOwner(ctx, () => ctx.caller.desktop.prefs.set(next));
			return { text: "The desktop layout is saved." };
		},
	});

	registry.registerTool({
		name: "custom_app_add",
		shows: "pairs",
		description:
			"Add a custom app to the owner's desktop: a title, an http(s) address and optionally an icon. With route, the address (a device on the home network) is also served through neod under a name of the gateway zone, for LAN or Tailscale only; that needs a signed-in session.",
		risk: "safe",
		input: z.strictObject({
			title: DesktopAppTitle,
			url: DesktopAppUrl,
			icon: IconRef.optional(),
			route: AppRouteInput.optional(),
		}),
		async execute(input, ctx): Promise<ToolResult> {
			const app = await asOwner(ctx, () =>
				ctx.caller.desktop.apps.create({
					title: input.title,
					url: input.url,
					...(input.icon === undefined ? {} : { icon: input.icon }),
					...(input.route === undefined ? {} : { route: routeOf(input.route) }),
				}),
			);
			return { text: `Added the app "${app.title}" (${app.id}).` };
		},
	});

	registry.registerTool({
		name: "custom_app_edit",
		shows: "pairs",
		description:
			"Change a custom app: title, address, icon, or its route (an object sets or changes it, null removes it). Changing a route needs a signed-in session. Find ids with settings_get desktop.",
		risk: "safe",
		input: z.strictObject({
			id: z.string().regex(/^[a-z0-9]{12}$/),
			title: DesktopAppTitle.optional(),
			url: DesktopAppUrl.optional(),
			icon: IconRef.optional(),
			route: AppRouteInput.nullable().optional(),
		}),
		async execute(input, ctx): Promise<ToolResult> {
			const app = await asOwner(ctx, () =>
				ctx.caller.desktop.apps.update({
					id: input.id,
					...(input.title === undefined ? {} : { title: input.title }),
					...(input.url === undefined ? {} : { url: input.url }),
					...(input.icon === undefined ? {} : { icon: input.icon }),
					...(input.route === undefined
						? {}
						: { route: input.route === null ? null : routeOf(input.route) }),
				}),
			);
			return { text: `Changed the app "${app.title}" (${app.id}).` };
		},
	});

	registry.registerTool({
		name: "custom_app_remove",
		shows: "pairs",
		description:
			"Remove a custom app from the owner's desktop, and its route through neod if it has one. An app whose address asks for sign-in with neod is deleted by the owner in the panel, with the password: this tool is refused there.",
		risk: "safe",
		input: z.strictObject({ id: z.string().regex(/^[a-z0-9]{12}$/) }),
		async execute(input, ctx): Promise<ToolResult> {
			await asOwner(ctx, () =>
				ctx.caller.desktop.apps.delete({ id: input.id }),
			);
			return { text: `Removed the app ${input.id}.` };
		},
	});

	registry.registerTool({
		name: "publishing_get",
		shows: "pairs",
		description:
			"Show how a Docker stack or a machine is published: internal names (id, label, access), the direct LAN port, LAN access, web addresses and public Cloudflare names. Give stack or machine.",
		risk: "read",
		input: z.object({
			stack: z.string().max(100).optional(),
			machine: z.string().max(100).optional(),
		}),
		async execute(input, ctx): Promise<ToolResult> {
			return {
				text: json(await exposureOf(ctx, input, Boolean(deps.appLogin))),
			};
		},
	});

	registry.registerTool({
		name: "publishing_set",
		shows: "pairs",
		description: `Change how a stack or machine is published. Private actions (${PRIVATE_ACTIONS.join(", ")}) are for the home network only: access is lan (default) or tailnet, and they run like other safe changes (an internal name of a service that is not on neo-proxy yet is served only after stack_deploy; lan matches only clients on the LAN network, a device that reaches neod over Tailscale needs tailnet, and one that does not match gets a 403 page that says who may open the name), except that switching stack_lan_access ON (the stack's containers can then reach the home network, such as the NAS and the router) always asks the owner first; switching it off does not. Public actions (${CLOUDFLARE_ACTIONS.join(", ")}) put a name on the internet through Cloudflare (zone, policy {mode public} or {mode access, emails}); they always ask the owner first. Adding people to a name that exists (an e-mail address more, or access to public) is done by the owner in the panel, with the password: this tool is refused there. Fields: name (stack or machine), id (internal name or public name id), slot (machine web address), label, service, port, containerPort, hostPort, scheme, tlsInsecure, enabled, auth (neod or none), access, zone, policy, target {port, scheme, tlsInsecure}, box (stack_direct and stack_lan_access: the box the app is on, needed when it is not this server). Read publishing_get first.`,
		risk: publishingRisk,
		input: PublishingInput,
		async execute(input, ctx): Promise<ToolResult> {
			return { text: await publish(ctx, input) };
		},
	});
};
