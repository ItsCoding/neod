import { readFileSync } from "node:fs";
import { defaultDesktopPrefs, NeoError } from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	callerFor,
	callTool,
	ownerContext,
	registryOf,
	riskOf,
	toolCtx,
} from "../../../test/assistant-tool-kit.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit, desktopApp } from "../../db/schema.js";
import { DesktopApps } from "../../desktop/apps.js";
import { readDesktopPrefs } from "../../desktop/prefs.js";
import { ToolFailure } from "../registry.js";
import { PublishingInput } from "./publishing-risk.js";
import { maskSecrets, settingsTools } from "./settings.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

/** The names this module may register: the allowed list, written out here and not read from the module. */
const ALLOWED = {
	read: ["publishing_get", "settings_get"],
	write: [
		"custom_app_add",
		"custom_app_edit",
		"custom_app_remove",
		"desktop_layout_set",
		"desktop_prefs_set",
		"publishing_set",
	],
};

const failure = async (run: () => Promise<unknown>): Promise<string> => {
	try {
		await run();
	} catch (error) {
		if (error instanceof ToolFailure) return error.message;
		throw error;
	}
	throw new Error("expected a ToolFailure");
};

describe("what the module may register", () => {
	test("exactly the allowed tools, with the classes of the owner's rules", () => {
		const registry = registryOf(settingsTools);
		const tools = registry.tools();
		expect(tools.map((t) => t.name).sort()).toEqual(
			[...ALLOWED.read, ...ALLOWED.write].sort(),
		);
		const risks = Object.fromEntries(tools.map((t) => [t.name, t.risk]));
		for (const name of ALLOWED.read) expect(risks[name]).toBe("read");
		for (const name of ALLOWED.write.filter((n) => n !== "publishing_set"))
			expect(risks[name]).toBe("safe");
		// the function form: the class comes from the input
		expect(typeof risks.publishing_set).toBe("function");
	});

	test("the description of publishing_set says that switching stack LAN access on asks first", () => {
		const description =
			registryOf(settingsTools)
				.tools()
				.find((t) => t.name === "publishing_set")?.description ?? "";
		expect(description).toMatch(
			/switching stack_lan_access ON .* always asks the owner first; switching it off does not/,
		);
	});

	test("the description of custom_app_remove says where an app with sign-in is deleted", () => {
		const description =
			registryOf(settingsTools)
				.tools()
				.find((t) => t.name === "custom_app_remove")?.description ?? "";
		expect(description).toMatch(
			/asks for sign-in with neod is deleted by the owner in the panel, with the password/,
		);
	});

	test("a name outside the allowed list fails this test (nothing for network, storage, gateway, Cloudflare account, updates, backups, SSH, TOTP or tokens)", () => {
		const registry = registryOf(settingsTools);
		const forbidden =
			/(network|storage|mount|nas|gateway|dns|tailscale|cloudflare|tunnel|update|upgrade|apt|backup|ssh|known_hosts|totp|token|key|password|secret|reboot)/;
		for (const { name } of registry.tools()) {
			expect(
				[...ALLOWED.read, ...ALLOWED.write],
				`${name} is not an allowed settings tool`,
			).toContain(name);
			expect(
				name,
				`${name} looks like a tool for a read-only area`,
			).not.toMatch(forbidden);
		}
	});

	test("the module calls only the allowed routers (static check of its source)", () => {
		const source = readFileSync(
			new URL("./settings.ts", import.meta.url),
			"utf8",
		);
		const used = new Set(
			[...source.matchAll(/caller\.([A-Za-z]+(?:\.[A-Za-z]+)*)/g)].map(
				(m) => m[1],
			),
		);
		const allowedReads = [
			"desktop.prefs.get",
			"desktop.apps.list",
			// the id of an address, for app_signin_on
			"desktop.services.list",
			"network.tailscale.status",
			"network.dns.status",
			"network.gateway.status",
			"storage.mounts.list",
			"cloudflare.status",
			"cloudflare.hostnames",
			"updates.apt.status",
			"autoUpdate.defaults",
			"autoUpdate.items",
			"neoUpdate.get",
			"backups.defaults.get",
			"sshKeys.list",
			"knownHosts.list",
			"totp.status",
			"stacks.publishing.get",
			"machines.webAddress.get",
			"machines.hostnames.list",
		];
		const allowedWrites = [
			"desktop.prefs.set",
			"desktop.apps.create",
			"desktop.apps.update",
			"desktop.apps.delete",
			"stacks.publishing.addInternal",
			"stacks.publishing.updateInternal",
			"stacks.publishing.removeInternal",
			"stacks.publishing.setDirect",
			"stacks.publishing.setLanAccess",
			"machines.webAddress.set",
			"machines.webAddress.remove",
			"stacks.publishing.hostnames.add",
			"stacks.publishing.hostnames.update",
			"stacks.publishing.hostnames.remove",
			"machines.hostnames.add",
			"machines.hostnames.update",
			"machines.hostnames.remove",
		];
		for (const path of used)
			expect(
				[...allowedReads, ...allowedWrites],
				`settings.ts calls caller.${path}`,
			).toContain(path);
		// the read-only areas are only ever read: their paths appear only as `status`, `list`, `get`, `policy`
		for (const path of used)
			if (
				/^(network|storage|cloudflare|updates|autoUpdate|neoUpdate|backups|sshKeys|knownHosts|totp)\./.test(
					path ?? "",
				)
			)
				expect(path).toMatch(
					/\.(status|list|get|policy|hostnames|defaults|items)$/,
				);
	});
});

// ---- settings_get ----

const AUTO_DEFAULTS = {
	mode: "notify",
	schedule: { everyDays: 7, at: "04:00" },
	windowMinutes: 120,
	allowRestart: false,
	allowReboot: true,
	stackBackup: { enabled: true, mounts: "stack-backup-selection" },
	vmBackup: { enabled: true },
	hostScope: "security",
};

const SECRETS = {
	cfToken: "cfut_9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddccbbaa",
	last4: "ZX81",
	authUrl: "https://login.tailscale.com/a/LOGINSECRET123",
	totpSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
	recovery: "recov-1111-2222-3333",
	privateKey:
		"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----",
	apiKey: "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV",
	password: "hunter2-hunter2",
};

function readerCaller(over: Record<string, unknown> = {}) {
	const prefs = defaultDesktopPrefs();
	return {
		desktop: {
			prefs: { get: async () => prefs },
			apps: {
				list: async () => [
					{
						id: "aaaaaaaaaaaa",
						title: "NAS",
						url: "http://192.168.1.50:8123",
						icon: { kind: "favicon" },
						route: {
							routeId: "bbbbbbbbbbbb",
							label: "nas",
							origin: "https://nas.lab.example.test",
							auth: "neo",
							access: { kind: "lan" },
							tlsInsecure: false,
							ip: "192.168.1.50",
							port: 8123,
							scheme: "http",
							disabled: null,
							secretHeader: SECRETS.password,
						},
						createdAt: 1,
						updatedAt: 1,
					},
				],
			},
		},
		network: {
			tailscale: {
				status: async () => ({
					installed: true,
					backend: "running",
					ipv4: "100.64.0.5",
					ipv6: null,
					dnsName: "neo.example-tailnet.ts.net",
					tailnet: "owner.example",
					authUrl: SECRETS.authUrl,
					health: [],
					version: "1.80.0",
					acceptRoutes: false,
					advertisedByPeers: [],
				}),
			},
			dns: {
				status: async () => ({
					tailscale: {
						enabled: true,
						active: true,
						listen: "100.64.0.5",
						answer: "100.64.0.5",
						message: null,
					},
					lan: {
						enabled: false,
						active: false,
						listen: null,
						answer: null,
						message: null,
					},
					lanSettings: {
						upstreams: [],
						effective: ["1.1.1.1"],
						publicWildcard: false,
					},
				}),
			},
			gateway: {
				status: async () => ({
					configured: true,
					names: { base: "example.test", sub: "lab" },
					panelUrl: "https://neo.lab.example.test",
					issuer: "acme",
					acmeCa: "production",
					panelOrigins: [],
					caddy: {
						running: true,
						version: "2.9",
						lastApply: { at: 1, ok: true, message: null },
					},
					certificate: {
						state: "valid",
						issuer: "R11",
						notAfter: 99,
						message: null,
					},
					token: {
						set: true,
						last4: SECRETS.last4,
						zone: "example.test",
						verifiedAt: 5,
					},
					listen: { lan: "192.168.1.2", tailscale: "100.64.0.5" },
					locked: false,
				}),
			},
		},
		storage: {
			mounts: {
				list: async () => [
					{
						spec: {
							name: "nas1",
							server: "192.168.1.9",
							export: "/volume1/neo",
							version: "3",
							readOnly: false,
						},
						purposes: ["docker"],
						status: {
							name: "nas1",
							state: "mounted",
							since: 1,
							message: null,
							freeBytes: 10,
							sizeBytes: 100,
						},
					},
				],
			},
		},
		cloudflare: {
			status: async () => ({
				configured: true,
				token: {
					valid: true,
					scopes: [{ scope: "dns", ok: true }],
					checkedAt: 1,
					last4: SECRETS.last4,
					value: SECRETS.cfToken,
				},
				account: { id: SECRETS.apiKey, name: "Home" },
				zones: ["example.test"],
				tunnel: {
					id: "t1",
					name: "neo",
					state: "healthy",
					connections: 4,
					since: 1,
					version: "2025.1",
				},
				access: {
					teamDomain: "home.cloudflareaccess.com",
					idps: {
						defaultIds: ["otp"],
						chosen: false,
						known: null,
						checkedAt: null,
					},
					defaultEmails: ["owner@example.test"],
					sessionDuration: "24h",
				},
				panel: {
					hostname: "neo.example.test",
					idpIds: null,
					label: "neo",
					emails: [],
					enabled: true,
					gate: { ok: true, reason: null },
				},
				hooksHostname: null,
				health: null,
			}),
			hostnames: async () => [
				{
					id: "h1",
					hostname: "app.example.test",
					label: "app",
					zone: "example.test",
					service: "web",
					port: 80,
					access: { mode: "access", emails: ["owner@example.test"] },
					stack: "web",
					machine: null,
					target: null,
					enabled: true,
					dns: "ok",
					lastCheck: null,
				},
			],
		},
		updates: {
			apt: {
				status: async () => ({
					available: true,
					running: null,
					lastCheck: {
						checkedAt: 1,
						packages: [{}, {}],
						keptBack: [],
						downloadBytes: null,
					},
					lastCheckError: null,
					reboot: { required: false, packages: [] },
					securityUpdates: {
						enabled: true,
						byNeo: true,
						installed: true,
						lastRun: null,
					},
				}),
			},
		},
		autoUpdate: {
			defaults: async () => AUTO_DEFAULTS,
			items: async () => ({
				defaults: AUTO_DEFAULTS,
				items: [
					{ kind: "stack", effective: { mode: "auto" } },
					{ kind: "stack", effective: { mode: "notify" } },
					{ kind: "vm", effective: { mode: "notify" } },
					{ kind: "container", effective: { mode: "off" } },
				],
			}),
		},
		neoUpdate: {
			get: async () => ({
				runningVersion: "1.2.3",
				runningMigrations: 38,
				releases: [],
				rollback: null,
				pending: null,
				upload: null,
				active: null,
				last: null,
				available: true,
			}),
		},
		backups: {
			defaults: {
				get: async () => ({
					at: "02:30",
					days: ["mon"],
					target: { mount: "nas1", folder: "backups" },
					encryptFirmware: false,
					retention: { daily: 7, weekly: 4, monthly: 6 },
				}),
			},
		},
		sshKeys: {
			list: async () => [
				{
					name: "default",
					type: "ed25519",
					fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
					publicKey: "ssh-ed25519 AAAAC3Nza owner@neo",
					comment: "owner@neo",
					isDefault: true,
					createdAt: 1,
					lastUsedAt: 2,
					privateKey: SECRETS.privateKey,
				},
			],
		},
		knownHosts: {
			list: async () => [
				{
					host: "git.example.test",
					port: 22,
					keyType: "ssh-ed25519",
					fingerprint: "SHA256:xyz",
					firstSeenAt: 1,
				},
			],
		},
		totp: {
			status: async () => ({
				enabled: true,
				recoveryCodesRemaining: 7,
				secret: SECRETS.totpSecret,
				recoveryCodes: [SECRETS.recovery],
			}),
		},
		...over,
	};
}

const getSettings = async (input: unknown = {}, caller = readerCaller()) => {
	const registry = registryOf(settingsTools);
	return callTool(registry, "settings_get", input, toolCtx(caller));
};

describe("settings_get", () => {
	test("is a read, shows every area, and no secret appears anywhere in it", async () => {
		const { risk, result } = await getSettings();
		expect(risk).toBe("read");
		for (const [name, secret] of Object.entries(SECRETS))
			expect(result.text, `the ${name} leaked`).not.toContain(secret);
		// the planted fields themselves are named nowhere
		expect(result.text).not.toMatch(
			/privateKey|recoveryCodes\b|authUrl|secretHeader/,
		);
		const shown = JSON.parse(result.text);
		expect(Object.keys(shown).sort()).toEqual([
			"backups",
			"cloudflare",
			"desktop",
			"gateway",
			"network",
			"security",
			"storage",
			"updates",
		]);
	});

	test("what is safe to know is there", async () => {
		const shown = JSON.parse((await getSettings()).result.text);
		expect(shown.cloudflare).toMatchObject({
			configured: true,
			tokenSet: true,
			tokenValid: true,
			account: "Home",
			tunnel: { name: "neo", state: "healthy" },
		});
		expect(shown.cloudflare.publicNames[0]).toMatchObject({
			hostname: "app.example.test",
			access: "access",
		});
		expect(shown.gateway).toMatchObject({
			tokenSet: true,
			zone: "example.test",
		});
		expect(shown.network.tailscale).toMatchObject({
			ipv4: "100.64.0.5",
			backend: "running",
		});
		expect(shown.storage[0]).toMatchObject({
			name: "nas1",
			server: "192.168.1.9",
			state: "mounted",
		});
		expect(shown.updates.apt.securityUpdates.enabled).toBe(true);
		expect(shown.updates.autoUpdate).toEqual({
			defaults: {
				mode: "notify",
				schedule: { everyDays: 7, at: "04:00" },
				windowMinutes: 120,
				allowRestart: false,
				allowReboot: true,
				hostScope: "security",
			},
			itemsPerMode: { off: 1, notify: 2, auto: 1 },
		});
		expect(shown.updates.images).toBeUndefined();
		expect(shown.updates.neo.runningVersion).toBe("1.2.3");
		expect(shown.updates.apt.kernelHold).toBeNull();
		expect(shown.updates.apt.lastCheck).toMatchObject({
			securityKernel: null,
			howASecurityKernelGetsIn: null,
			newerKernel: null,
		});

		// a waiting reboot that must not happen is not advised: the reason is given instead
		const caller = readerCaller();
		const status = caller.updates.apt.status;
		caller.updates.apt.status = async () => ({
			...(await status()),
			lastCheck: {
				checkedAt: 1,
				packages: [],
				keptBack: [],
				downloadBytes: null,
				kernels: [{ meta: "linux-image-amd64", held: "/boot is full." }],
				manualKernels: [{ meta: "linux-image-rt-amd64" }],
			},
			reboot: { required: true, packages: [] },
			kernelHold: {
				why: "incomplete",
				running: "6.12.38+deb13-amd64",
				newest: "6.12.48+deb13-amd64",
			},
		});
		const held = JSON.parse((await getSettings({}, caller)).result.text);
		expect(held.updates.apt.lastCheck).toMatchObject({
			securityKernel: "a security kernel is held: /boot is full.",
			howASecurityKernelGetsIn: null,
			newerKernel: "a newer kernel waits: sudo apt upgrade",
		});
		expect(held.updates.apt).toMatchObject({
			rebootRequired: false,
			kernelHold: {
				title: "Do not reboot: kernel 6.12.48+deb13-amd64 has no initramfs",
			},
		});
		expect(shown.backups.retention).toEqual({
			daily: 7,
			weekly: 4,
			monthly: 6,
		});
		expect(shown.security.sshKeys[0].fingerprint).toMatch(/^SHA256:/);
		expect(shown.security.totp).toEqual({
			enabled: true,
			recoveryCodesRemaining: 7,
		});
		expect(shown.desktop.customApps[0]).toMatchObject({
			id: "aaaaaaaaaaaa",
			route: { label: "nas", address: "http://192.168.1.50:8123" },
		});
		expect(shown.desktop.prefs.dock.position).toBe("bottom");
	});

	test("one section at a time", async () => {
		const shown = JSON.parse(
			(await getSettings({ section: "gateway" })).result.text,
		);
		expect(Object.keys(shown)).toEqual(["gateway"]);
		await expect(getSettings({ section: "ssh" })).rejects.toThrow();
	});

	test("a secret in a free-text field of a router answer is still caught when it looks like one", async () => {
		const caller = readerCaller({
			storage: {
				mounts: {
					list: async () => [
						{
							spec: {
								name: "nas1",
								server: "s",
								export: "/e",
								version: "3",
								readOnly: false,
							},
							purposes: [],
							status: {
								name: "nas1",
								state: "failed",
								since: null,
								message: `mount error with ${SECRETS.apiKey} and ${SECRETS.privateKey}`,
								freeBytes: null,
								sizeBytes: null,
							},
						},
					],
				},
			},
		});
		const { result } = await getSettings({ section: "storage" }, caller);
		expect(result.text).not.toContain(SECRETS.apiKey);
		expect(result.text).not.toContain("BEGIN OPENSSH");
	});

	test("a section whose service is off or broken shows as unavailable and does not fail the rest", async () => {
		const caller = readerCaller({
			cloudflare: {
				status: async () => {
					throw new TRPCError({
						code: "SERVICE_UNAVAILABLE",
						message: "Cloudflare is not enabled",
						cause: new NeoError("UNAVAILABLE", "Cloudflare is not enabled"),
					});
				},
				hostnames: async () => [],
			},
			totp: {
				status: async () => {
					throw new Error("db exploded: /var/lib/neo/secret.db");
				},
			},
		});
		const shown = JSON.parse((await getSettings({}, caller)).result.text);
		expect(shown.cloudflare).toEqual({
			unavailable: "Cloudflare is not enabled",
		});
		expect(shown.security).toEqual({ unavailable: "This could not be read." });
		expect(shown.gateway.configured).toBe(true);
		expect(JSON.stringify(shown)).not.toContain("secret.db");
	});

	test("a stopped run ends it", async () => {
		const registry = registryOf(settingsTools);
		const ctx = toolCtx(readerCaller());
		ctx.abort();
		expect(
			await failure(() => callTool(registry, "settings_get", {}, ctx)),
		).toBe("The run was stopped.");
	});

	test("the answer is cut at a limit", async () => {
		const apps = Array.from({ length: 400 }, (_, i) => ({
			id: `a${String(i).padStart(11, "0")}`,
			title: `App ${i} ${"x".repeat(40)}`,
			url: `http://192.168.1.${i % 250}:8000`,
			icon: { kind: "favicon" },
			route: null,
		}));
		const caller = readerCaller();
		caller.desktop.apps.list = async () => apps as never;
		const { result } = await getSettings({}, caller);
		expect(result.text).toContain("(cut; ask for one section)");
		expect(result.text.length).toBeLessThan(25_000);
	});
});

describe("maskSecrets", () => {
	test("hides secret-looking keys and values at any depth, keeps flags and plain facts", () => {
		const out = maskSecrets({
			name: "x",
			token: "abc",
			tokenSet: true,
			tokenValid: false,
			nested: [{ apiKey: "k", password: "p", ok: 1, note: "fine" }],
			url: "https://x.test/a?b=c",
			text: `see ${SECRETS.apiKey}`,
			otp: "otpauth://totp/neo?secret=AAAA",
			last4: "1234",
			recoveryCodesRemaining: 3,
			recoveryCodes: ["a"],
			authUrl: "https://login.tailscale.com/a/x",
		});
		expect(out).toEqual({
			name: "x",
			token: "[hidden]",
			tokenSet: true,
			tokenValid: false,
			nested: [
				{ apiKey: "[hidden]", password: "[hidden]", ok: 1, note: "fine" },
			],
			url: "https://x.test/a?b=c",
			text: "[hidden]",
			otp: "[hidden]",
			last4: "[hidden]",
			recoveryCodesRemaining: 3,
			recoveryCodes: "[hidden]",
			authUrl: "[hidden]",
		});
	});

	test("a structure nested beyond the bound is hidden, not walked", () => {
		let deep: unknown = "end";
		for (let i = 0; i < 30; i += 1) deep = { a: deep };
		expect(JSON.stringify(maskSecrets(deep))).toContain("[hidden]");
	});
});

// ---- desktop preferences, shortcuts and the Overview ----

function desktopSetup(features = ["home", "desktop"]) {
	const db = openDb(":memory:");
	runMigrations(db);
	const apps = new DesktopApps({ db, clock: () => 1_800_000_000_000 });
	cleanup.push(() => db.$client.close());
	const owner = ownerContext({
		db,
		features,
		services: { desktopApps: apps },
	});
	const registry = registryOf(settingsTools);
	const ctx = toolCtx(callerFor(owner));
	return {
		db,
		registry,
		ctx,
		run: (name: string, input: unknown) => callTool(registry, name, input, ctx),
		prefs: () => readDesktopPrefs(db),
		audits: () =>
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
	};
}

describe("desktop preferences", () => {
	test("change only the fields given and keep the rest", async () => {
		const t = desktopSetup();
		const before = t.prefs();
		const { risk, result } = await t.run("desktop_prefs_set", {
			dock: { position: "left", magnification: { enabled: false } },
			accent: "neo",
			animations: "reduced",
			snapping: { enabled: false },
			wallpaper: { preset: "aurora" },
		});
		expect(risk).toBe("safe");
		expect(result.text).toBe("The desktop preferences are saved.");
		const after = t.prefs();
		expect(after.dock).toEqual({
			...before.dock,
			position: "left",
			magnification: { ...before.dock.magnification, enabled: false },
		});
		expect(after.snapping).toEqual({ ...before.snapping, enabled: false });
		expect(after).toMatchObject({
			animations: "reduced",
			wallpaper: { kind: "preset", id: "aurora" },
			defaultView: before.defaultView,
			placement: before.placement,
			overrides: before.overrides,
		});
		// the router's own audit row, with the sections (never the values)
		expect(t.audits()).toContain(
			"desktop.prefs.set dock,wallpaper,animations,snapping",
		);
	});

	// G7 M-3: there is no classic view to start in any more; the tool must not say a retired setting is saved.
	test("the retired default view is refused, and Open at start is what the tool offers instead", async () => {
		const t = desktopSetup();
		await expect(
			t.run("desktop_prefs_set", { defaultView: "classic" }),
		).rejects.toThrow();
		await expect(
			t.run("desktop_prefs_set", { defaultView: "desktop" }),
		).rejects.toThrow();
		expect(t.prefs()).toEqual(defaultDesktopPrefs());
	});

	test("the retired snapping settings are refused and said to be gone; what is stored stays", async () => {
		const t = desktopSetup();
		for (const bad of [{ quarters: false }, { edgeThreshold: 12 }])
			await expect(
				t.run("desktop_prefs_set", { snapping: bad }),
				JSON.stringify(bad),
			).rejects.toThrow("are gone");
		expect(t.prefs()).toEqual(defaultDesktopPrefs());
	});

	test("Open at start (the app that opens at /) is one of the preferences, and only the two known values pass", async () => {
		const t = desktopSetup();
		expect(t.prefs().startApp).toBe("home");
		await t.run("desktop_prefs_set", { startApp: "last" });
		expect(t.prefs().startApp).toBe("last");
		expect(t.audits()).toContain("desktop.prefs.set startApp");
		await t.run("desktop_prefs_set", { accent: "neo" });
		expect(t.prefs().startApp).toBe("last");
		await expect(
			t.run("desktop_prefs_set", { startApp: "machines" }),
		).rejects.toThrow();
	});

	test("what is not a preference of this tool is refused before anything runs", async () => {
		const t = desktopSetup();
		for (const bad of [
			{ wallpaper: { kind: "custom", hash: "a".repeat(64) } },
			{ wallpaper: { hash: "a".repeat(64) } },
			{ dock: { size: 500 } },
			{ dock: { position: "top" } },
			{ placement: { dock: [] } },
			{ overrides: {} },
			{ v: 2 },
			{ unknown: 1 },
		])
			await expect(
				t.run("desktop_prefs_set", bad),
				JSON.stringify(bad),
			).rejects.toThrow();
		expect(t.prefs()).toEqual(defaultDesktopPrefs());
	});

	test("the desktop feature being off gives the router's sentence", async () => {
		const t = desktopSetup(["home"]);
		expect(
			await failure(() => t.run("desktop_prefs_set", { accent: "neo" })),
		).toBe("This feature is not enabled");
	});
});

describe("desktop shortcuts and the Overview", () => {
	test("the Dock, the desktop icons, the drawer and folders are set; the Overview is the app builtin:home", async () => {
		const t = desktopSetup();
		const { risk } = await t.run("desktop_layout_set", {
			dock: ["builtin:home", "builtin:machines"],
			desktop: [{ ref: "builtin:home", col: 0, row: 1 }],
			drawerOrder: ["builtin:docker", "builtin:home"],
			folders: [{ id: "f1", title: "Ops", refs: ["builtin:docker"] }],
			overrides: { "builtin:home": { title: "Start", hidden: false } },
		});
		expect(risk).toBe("safe");
		expect(t.prefs().placement).toEqual({
			dock: ["builtin:home", "builtin:machines"],
			desktop: [{ ref: "builtin:home", col: 0, row: 1 }],
			drawer: {
				order: ["builtin:docker", "builtin:home"],
				folders: [{ id: "f1", title: "Ops", refs: ["builtin:docker"] }],
			},
		});
		expect(t.prefs().overrides).toEqual({
			"builtin:home": { title: "Start", hidden: false },
		});
		// a second call changes only what it names; an override can be cleared again
		await t.run("desktop_layout_set", {
			dock: ["builtin:home"],
			clearOverrides: ["builtin:home"],
		});
		expect(t.prefs().placement.dock).toEqual(["builtin:home"]);
		expect(t.prefs().placement.desktop).toEqual([
			{ ref: "builtin:home", col: 0, row: 1 },
		]);
		expect(t.prefs().overrides).toEqual({});
		expect(
			t.audits().filter((a) => a.startsWith("desktop.prefs.set")),
		).toHaveLength(2);
	});

	test("an invalid ref or an oversized list never reaches the router", async () => {
		const t = desktopSetup();
		await expect(
			t.run("desktop_layout_set", { dock: ["not a ref"] }),
		).rejects.toThrow();
		await expect(
			t.run("desktop_layout_set", {
				dock: Array.from({ length: 25 }, (_, i) => `app:a${i}`),
			}),
		).rejects.toThrow();
		await expect(
			t.run("desktop_layout_set", {
				overrides: { "app:x": { icon: { kind: "url", url: "javascript:1" } } },
			}),
		).rejects.toThrow();
		expect(t.prefs()).toEqual(defaultDesktopPrefs());
	});
});

// ---- custom apps ----

describe("custom apps", () => {
	test("add, edit and remove a link app through the desktop router", async () => {
		const t = desktopSetup();
		const added = await t.run("custom_app_add", {
			title: "Router",
			url: "http://192.168.1.1",
			icon: { kind: "builtin", name: "globe" },
		});
		expect(added.risk).toBe("safe");
		const id = /\(([a-z0-9]{12})\)/.exec(added.result.text)?.[1] ?? "";
		expect(t.db.select().from(desktopApp).all()).toMatchObject([
			{ id, title: "Router", url: "http://192.168.1.1" },
		]);
		const edited = await t.run("custom_app_edit", {
			id,
			title: "Gateway",
			url: "https://192.168.1.1:8443",
		});
		expect(edited.risk).toBe("safe");
		expect(t.db.select().from(desktopApp).all()).toMatchObject([
			{ id, title: "Gateway", url: "https://192.168.1.1:8443" },
		]);
		const listed = JSON.parse(
			(await t.run("settings_get", { section: "desktop" })).result.text,
		);
		expect(listed.desktop.customApps).toMatchObject([{ id, title: "Gateway" }]);
		const removed = await t.run("custom_app_remove", { id });
		expect(removed.risk).toBe("safe");
		expect(t.db.select().from(desktopApp).all()).toEqual([]);
		expect(t.audits().filter((a) => a.startsWith("desktop.app."))).toEqual([
			"desktop.app.create",
			"desktop.app.update",
			"desktop.app.delete",
		]);
	});

	test("an address that is not http or https, a blank title and an unknown field are refused", async () => {
		const t = desktopSetup();
		for (const bad of [
			{ title: "x", url: "javascript:alert(1)" },
			{ title: "x", url: "file:///etc/passwd" },
			{ title: "x", url: "http://user:pw@host.test" },
			{ title: "  ", url: "http://a.test" },
			{
				title: "x",
				url: "http://a.test",
				route: { label: "a", auth: "neo", access: "any" },
			},
			{ title: "x", url: "http://a.test", acknowledge: true },
		])
			await expect(
				t.run("custom_app_add", bad),
				JSON.stringify(bad),
			).rejects.toThrow();
		expect(t.db.select().from(desktopApp).all()).toEqual([]);
	});

	test("a route goes through neod with LAN access unless Tailscale is asked for", async () => {
		const create = vi.fn(async () => ({ id: "aaaaaaaaaaaa", title: "NAS" }));
		const update = vi.fn(async () => ({ id: "aaaaaaaaaaaa", title: "NAS" }));
		const caller = { desktop: { apps: { create, update } } };
		const registry = registryOf(settingsTools);
		const ctx = toolCtx(caller);
		await callTool(
			registry,
			"custom_app_add",
			{
				title: "NAS",
				url: "http://192.168.1.50",
				route: { label: "nas", auth: "neo" },
			},
			ctx,
		);
		expect(create).toHaveBeenCalledWith({
			title: "NAS",
			url: "http://192.168.1.50",
			route: {
				label: "nas",
				auth: "neo",
				access: { kind: "lan" },
				tlsInsecure: false,
			},
		});
		await callTool(
			registry,
			"custom_app_edit",
			{
				id: "aaaaaaaaaaaa",
				route: {
					label: "nas",
					auth: "none",
					access: "tailnet",
					tlsInsecure: true,
				},
			},
			ctx,
		);
		expect(update).toHaveBeenLastCalledWith({
			id: "aaaaaaaaaaaa",
			route: {
				label: "nas",
				auth: "none",
				access: { kind: "tailnet" },
				tlsInsecure: true,
			},
		});
		await callTool(
			registry,
			"custom_app_edit",
			{ id: "aaaaaaaaaaaa", route: null },
			ctx,
		);
		expect(update).toHaveBeenLastCalledWith({
			id: "aaaaaaaaaaaa",
			route: null,
		});
	});
});

// ---- publishing ----

function publishingCaller(
	own: { ip?: string | null; pendingDeploy?: string | null } = {},
) {
	const ok = (name: string) =>
		vi.fn(async (..._args: unknown[]) => ({ ok: name }));
	/** The stack's publishing as the router reports it after a change: one name, lan only. */
	const exposure = () => ({
		gateway: true,
		internal: [
			{
				id: "slot1",
				enabled: true,
				label: "nas",
				service: "app",
				port: 80,
				url: "https://nas.lab.example.test",
				ip: own.ip === undefined ? "172.18.0.5" : own.ip,
				access: { kind: "lan" },
				auth: "none",
				routeId: own.ip === null ? null : "r1",
				check: null,
			},
		],
		direct: null,
		lanAccess: false,
		hostnames: [],
		pendingDeploy: own.pendingDeploy ?? null,
	});
	const calls = {
		addInternal: vi.fn(async (..._args: unknown[]) => exposure()),
		updateInternal: vi.fn(async (..._args: unknown[]) => exposure()),
		removeInternal: vi.fn(async (..._args: unknown[]) => exposure()),
		setDirect: ok("setDirect"),
		setLanAccess: ok("setLanAccess"),
		hostAdd: ok("hostAdd"),
		hostUpdate: ok("hostUpdate"),
		hostRemove: ok("hostRemove"),
		webSet: ok("webSet"),
		webRemove: ok("webRemove"),
		mHostAdd: ok("mHostAdd"),
		mHostUpdate: ok("mHostUpdate"),
		mHostRemove: ok("mHostRemove"),
	};
	const caller = {
		stacks: {
			publishing: {
				addInternal: calls.addInternal,
				updateInternal: calls.updateInternal,
				removeInternal: calls.removeInternal,
				setDirect: calls.setDirect,
				setLanAccess: calls.setLanAccess,
				hostnames: {
					add: calls.hostAdd,
					update: calls.hostUpdate,
					remove: calls.hostRemove,
				},
				get: async () => ({
					gateway: true,
					internal: [
						{
							id: "slot1",
							enabled: true,
							label: "nas",
							service: "app",
							port: 80,
							url: "https://nas.lab.example.test",
							ip: "172.18.0.5",
							access: { kind: "lan" },
							auth: "none",
							routeId: "r1",
							check: null,
						},
					],
					direct: null,
					lanAccess: false,
					hostnames: [
						{
							id: "h1",
							hostname: "app.example.test",
							enabled: true,
							access: { mode: "public" },
							label: "app",
							zone: "example.test",
							service: "app",
							port: 80,
							stack: "web",
							machine: null,
							target: null,
							dns: "ok",
							lastCheck: null,
						},
					],
				}),
			},
		},
		machines: {
			webAddress: {
				set: calls.webSet,
				remove: calls.webRemove,
				get: async () => [
					{
						slot: "a1",
						label: "pi",
						port: 80,
						scheme: "http",
						tlsInsecure: false,
						auth: "none",
						ip: "192.168.122.5",
						url: "https://pi.lab.example.test",
						ipMismatch: null,
					},
				],
			},
			hostnames: {
				add: calls.mHostAdd,
				update: calls.mHostUpdate,
				remove: calls.mHostRemove,
				list: async () => [],
			},
		},
	};
	return { caller, calls };
}

describe("publishing_set", () => {
	const registry = registryOf(settingsTools);
	const run = (input: unknown, caller: unknown = publishingCaller().caller) =>
		callTool(registry, "publishing_set", input, toolCtx(caller));

	test("the direct port and LAN access of an app on another box name the box, and are asked about", async () => {
		const { caller, calls } = publishingCaller();
		const far = {
			...caller,
			boxes: {
				list: async () => [
					{ id: "local", name: "neo-host" },
					{ id: "box-00000b02", name: "box-2" },
				],
			},
			stacks: {
				...caller.stacks,
				get: async () => ({ name: "web", box: "box-00000b02" }),
			},
		};
		const direct = {
			action: "stack_direct",
			name: "web",
			enabled: true,
			service: "app",
			containerPort: 80,
			hostPort: 8080,
		};
		const off = { action: "stack_lan_access", name: "web", enabled: false };
		for (const input of [direct, off])
			await expect(run(input, far)).rejects.toThrow(
				/^Say which box: web is on box-2\.$/,
			);
		expect(calls.setDirect).not.toHaveBeenCalled();
		expect(calls.setLanAccess).not.toHaveBeenCalled();
		for (const input of [direct, off])
			expect(
				riskOf(registry, "publishing_set", { ...input, box: "box-2" }),
			).toBe("control");
		await run({ ...direct, box: "box-2" }, far);
		expect(calls.setDirect).toHaveBeenCalledWith({
			name: "web",
			enabled: true,
			service: "app",
			containerPort: 80,
			hostPort: 8080,
		});
	});

	test("the class comes from the input, through the registry's schema", () => {
		const risk = (input: unknown) => riskOf(registry, "publishing_set", input);
		expect(
			risk({ action: "stack_lan_access", name: "web", enabled: true }),
		).toBe("always");
		expect(
			risk({ action: "stack_lan_access", name: "web", enabled: false }),
		).toBe("safe");
		expect(risk({ action: "stack_lan_access", name: "web" })).toBe("always");
		expect(
			risk({
				action: "stack_internal_add",
				name: "web",
				label: "nas",
				service: "app",
				port: 80,
				access: "tailnet",
			}),
		).toBe("safe");
		expect(
			risk({
				action: "stack_hostname_add",
				name: "web",
				label: "app",
				zone: "example.test",
				service: "app",
				port: 80,
				policy: { mode: "public" },
			}),
		).toBe("always");
		expect(
			risk({
				action: "stack_internal_add",
				name: "web",
				label: "nas",
				service: "app",
				port: 80,
				zone: "example.test",
			}),
		).toBe("always");
		expect(risk({ action: "machine_hostname_remove", id: "h1" })).toBe(
			"always",
		);
		expect(
			risk({
				action: "stack_lan_access",
				name: "web",
				enabled: true,
				tunnel: "main",
			}),
		).toBe("always");
	});

	describe("what the answer of an internal name action says", () => {
		const answer = async (
			input: unknown,
			own?: { ip?: string | null; pendingDeploy?: string | null },
		) => (await run(input, publishingCaller(own).caller)).result.text;

		test("a changed or removed name is named by its label, never by its row id", async () => {
			const update = await answer({
				action: "stack_internal_update",
				name: "web",
				id: "slot1",
				enabled: false,
			});
			expect(update).toContain("nas");
			expect(update).not.toContain("slot1");
			const remove = await answer({
				action: "stack_internal_remove",
				name: "web",
				id: "slot1",
			});
			expect(remove).toContain("nas");
			expect(remove).not.toContain("slot1");
		});

		test("a name whose service has no address on neo-proxy yet says it answers only after a deploy", async () => {
			const add = await answer(
				{
					action: "stack_internal_add",
					name: "web",
					label: "nas",
					service: "app",
					port: 80,
				},
				{ ip: null },
			);
			expect(add).toMatch(/stack_deploy/);
			const update = await answer(
				{ action: "stack_internal_update", name: "web", id: "slot1", port: 81 },
				{ ip: null },
			);
			expect(update).toMatch(/stack_deploy/);
			// a name that already has its address needs nothing
			const ready = await answer({
				action: "stack_internal_add",
				name: "web",
				label: "nas",
				service: "app",
				port: 80,
			});
			expect(ready).not.toMatch(/deploy/);
		});

		test("a pending change of the stack is worded as the stack's, not as a fact about the name just edited", async () => {
			// the pending change is one row per stack: this name holds an address (it may be served), and the reason is
			// about another name, so the note must not say that this name answers only after a deploy
			const reason = "the internal address other needs a deploy";
			const held = await answer(
				{
					action: "stack_internal_add",
					name: "web",
					label: "nas",
					service: "app",
					port: 80,
				},
				{ ip: "172.18.0.5", pendingDeploy: reason },
			);
			expect(held).toContain(
				`The stack has a change waiting for a deploy (stack_deploy): ${reason}.`,
			);
			expect(held).not.toContain("nas answers only after");
			const update = await answer(
				{ action: "stack_internal_update", name: "web", id: "slot1", port: 81 },
				{ ip: "172.18.0.5", pendingDeploy: reason },
			);
			expect(update).toContain("The stack has a change waiting for a deploy");
			expect(update).not.toContain("nas answers only after");
		});

		test("a name with no address says it answers only after a deploy, once, even when the stack has a pending change", async () => {
			const text = await answer(
				{
					action: "stack_internal_add",
					name: "web",
					label: "nas",
					service: "app",
					port: 80,
				},
				{ ip: null, pendingDeploy: "the internal address nas needs a deploy" },
			);
			expect(text).toContain("nas answers only after the stack is deployed");
			expect(text).not.toContain("The stack has a change");
		});

		test("the lan note only suggests what this tool accepts", async () => {
			const add = await answer({
				action: "stack_internal_add",
				name: "web",
				label: "nas",
				service: "app",
				port: 80,
			});
			expect(add).toContain("Use access tailnet");
			// `any` is not a value of this tool: it is only named as something the owner can set
			expect(add).not.toMatch(/use access [a-z ]*\bany\b/i);
			expect(add).toContain("this tool cannot set any");
			expect(
				PublishingInput.safeParse({
					action: "stack_internal_add",
					access: "any",
				}).success,
			).toBe(false);
			expect(
				PublishingInput.safeParse({
					action: "stack_internal_add",
					access: "tailnet",
				}).success,
			).toBe(true);
		});

		test("a lan-only name says that a device reaching neod over Tailscale does not match it", async () => {
			const add = await answer({
				action: "stack_internal_add",
				name: "web",
				label: "nas",
				service: "app",
				port: 80,
			});
			expect(add).toMatch(/lan/i);
			expect(add).toMatch(/Tailscale/);
			expect(add).toMatch(/403 page/);
			expect(add).not.toMatch(/No app at this name/);
		});
	});

	test("every private action goes to its router procedure with the owner's input checked by the shared schema", async () => {
		const { caller, calls } = publishingCaller();
		const go = (input: unknown) => run(input, caller);
		expect(
			(
				await go({
					action: "stack_internal_add",
					name: "web",
					label: "nas",
					service: "app",
					port: 80,
				})
			).risk,
		).toBe("safe");
		// LAN only unless Tailscale is asked for (the page's own default is wider)
		expect(calls.addInternal).toHaveBeenCalledWith({
			name: "web",
			label: "nas",
			service: "app",
			port: 80,
			access: { kind: "lan" },
		});
		await go({
			action: "stack_internal_add",
			name: "web",
			label: "t",
			service: "app",
			port: 81,
			access: "tailnet",
			auth: "neo",
		});
		expect(calls.addInternal).toHaveBeenLastCalledWith({
			name: "web",
			label: "t",
			service: "app",
			port: 81,
			access: { kind: "tailnet" },
			auth: "neo",
		});
		await go({
			action: "stack_internal_update",
			name: "web",
			id: "slot1",
			enabled: false,
		});
		expect(calls.updateInternal).toHaveBeenCalledWith({
			name: "web",
			id: "slot1",
			enabled: false,
		});
		await go({ action: "stack_internal_remove", name: "web", id: "slot1" });
		expect(calls.removeInternal).toHaveBeenCalledWith({
			name: "web",
			id: "slot1",
		});
		await go({
			action: "stack_direct",
			name: "web",
			enabled: true,
			service: "app",
			containerPort: 80,
			hostPort: 8080,
		});
		expect(calls.setDirect).toHaveBeenCalledWith({
			name: "web",
			enabled: true,
			service: "app",
			containerPort: 80,
			hostPort: 8080,
		});
		await go({ action: "stack_lan_access", name: "web", enabled: true });
		expect(calls.setLanAccess).toHaveBeenCalledWith({
			name: "web",
			enabled: true,
		});
		await go({
			action: "machine_web_address_set",
			name: "vm1",
			label: "pi",
			port: 8080,
		});
		const set = calls.webSet.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(set).toMatchObject({
			name: "vm1",
			label: "pi",
			port: 8080,
			scheme: "http",
			tlsInsecure: false,
		});
		expect(set.opId).toMatch(/^[0-9a-f-]{36}$/);
		expect(set).not.toHaveProperty("acknowledgeInfrastructure");
		await go({ action: "machine_web_address_remove", name: "vm1", slot: "a1" });
		expect(calls.webRemove).toHaveBeenCalledWith(
			expect.objectContaining({ name: "vm1", slot: "a1" }),
		);
		for (const cf of [
			calls.hostAdd,
			calls.hostUpdate,
			calls.hostRemove,
			calls.mHostAdd,
			calls.mHostUpdate,
			calls.mHostRemove,
		])
			expect(cf).not.toHaveBeenCalled();
	});

	test("the public actions go to the Cloudflare procedures and are always-ask", async () => {
		const { caller, calls } = publishingCaller();
		const go = (input: unknown) => run(input, caller);
		const added = await go({
			action: "stack_hostname_add",
			name: "web",
			label: "app",
			zone: "example.test",
			service: "app",
			port: 80,
			policy: { mode: "access", emails: ["a@example.test"] },
		});
		expect(added.risk).toBe("always");
		expect(calls.hostAdd).toHaveBeenCalledWith({
			name: "web",
			spec: {
				label: "app",
				zone: "example.test",
				service: "app",
				port: 80,
				access: { mode: "access", emails: ["a@example.test"] },
			},
		});
		expect(
			(await go({ action: "stack_hostname_update", id: "h1", enabled: false }))
				.risk,
		).toBe("always");
		expect(calls.hostUpdate).toHaveBeenCalledWith({ id: "h1", enabled: false });
		expect((await go({ action: "stack_hostname_remove", id: "h1" })).risk).toBe(
			"always",
		);
		expect(calls.hostRemove).toHaveBeenCalledWith({ id: "h1" });
		expect(
			(
				await go({
					action: "machine_hostname_add",
					name: "vm1",
					label: "pi",
					zone: "example.test",
					policy: { mode: "public" },
					target: { port: 80, scheme: "http", tlsInsecure: false },
				})
			).risk,
		).toBe("always");
		expect(calls.mHostAdd).toHaveBeenCalledWith({
			machine: "vm1",
			label: "pi",
			zone: "example.test",
			access: { mode: "public" },
			target: { port: 80, scheme: "http", tlsInsecure: false },
		});
		expect(
			(
				await go({
					action: "machine_hostname_update",
					id: "h2",
					target: { port: 81, scheme: "http", tlsInsecure: false },
				})
			).risk,
		).toBe("always");
		expect(
			(await go({ action: "machine_hostname_remove", id: "h2" })).risk,
		).toBe("always");
		// `acknowledgeInfrastructure` is the owner's word: the tool has no such field
		expect(calls.mHostAdd.mock.calls[0]?.[0]).not.toHaveProperty(
			"acknowledgeInfrastructure",
		);
	});

	test("a private action with a field it does not know is refused and calls nothing, whatever the owner would answer", async () => {
		const { caller, calls } = publishingCaller();
		expect(
			await failure(() =>
				run(
					{
						action: "stack_lan_access",
						name: "web",
						enabled: true,
						zone: "example.test",
					},
					caller,
				),
			),
		).toBe("These fields do not belong to stack_lan_access: zone.");
		expect(
			await failure(() =>
				run(
					{
						action: "stack_internal_add",
						name: "web",
						label: "nas",
						service: "app",
						port: 80,
						tunnelRoute: "main",
						policy: { mode: "public" },
					},
					caller,
				),
			),
		).toMatch(
			/^These fields do not belong to stack_internal_add: (tunnelRoute, policy|policy, tunnelRoute)\.$/,
		);
		for (const fn of Object.values(calls)) expect(fn).not.toHaveBeenCalled();
	});

	test("a missing field, a refused value and a router refusal are sentences", async () => {
		const { caller } = publishingCaller();
		expect(
			await failure(() =>
				run({ action: "stack_internal_add", name: "web" }, caller),
			),
		).toBe("stack_internal_add needs label.");
		expect(
			await failure(() =>
				run({ action: "stack_lan_access", enabled: true }, caller),
			),
		).toBe("stack_lan_access needs name.");
		expect(
			await failure(() =>
				run(
					{
						action: "stack_internal_add",
						name: "web",
						label: "Bad Label!",
						service: "app",
						port: 80,
					},
					caller,
				),
			),
		).toMatch(/^label: /);
		expect(
			await failure(() =>
				run(
					{
						action: "stack_hostname_add",
						name: "web",
						label: "app",
						zone: "example.test",
						service: "app",
						port: 80,
						policy: { mode: "access", emails: [] },
					},
					caller,
				),
			),
		).toMatch(/emails/);
		const refusing = {
			stacks: {
				publishing: {
					setLanAccess: async () => {
						throw new TRPCError({
							code: "FORBIDDEN",
							message: "Please sign in again to continue",
							cause: new NeoError(
								"FORBIDDEN",
								"Please sign in again to continue",
							),
						});
					},
				},
			},
		};
		expect(
			await failure(() =>
				run(
					{ action: "stack_lan_access", name: "web", enabled: true },
					refusing,
				),
			),
		).toBe("Please sign in again to continue");
		const broken = {
			stacks: {
				publishing: {
					setLanAccess: async () => {
						throw new Error("docker: secret detail");
					},
				},
			},
		};
		await expect(
			run({ action: "stack_lan_access", name: "web", enabled: true }, broken),
		).rejects.not.toBeInstanceOf(ToolFailure);
	});

	test("an address with sign-in is shown as such, with the id app_signin_on takes", async () => {
		const reg = registryOf(settingsTools, { appLogin: true });
		const fake = publishingCaller().caller as unknown as {
			stacks: { publishing: { get(): Promise<{ internal: object[] }> } };
			machines: { webAddress: { get(): Promise<object[]> } };
			desktop?: unknown;
		};
		const get = fake.stacks.publishing.get.bind(fake.stacks.publishing);
		fake.stacks.publishing.get = async () => {
			const view = await get();
			return {
				...view,
				internal: view.internal.map((n) => ({ ...n, auth: "login" })),
			};
		};
		fake.machines.webAddress.get = async () => [
			{
				slot: "a1",
				label: "pi",
				port: 80,
				scheme: "http",
				auth: "login",
				url: "https://pi.lab.example.test",
				ipMismatch: null,
			},
		];
		fake.desktop = {
			services: {
				list: async () => [
					{
						routeId: "bbbbbbbbbbbb",
						origin: "https://pi.lab.example.test",
					},
				],
			},
		};
		const read = async (input: object) =>
			JSON.parse(
				(await callTool(reg, "publishing_get", input, toolCtx(fake))).result
					.text,
			);
		expect((await read({ stack: "web" })).internalNames[0]).toMatchObject({
			auth: "login",
			routeId: "r1",
		});
		expect((await read({ machine: "vm1" })).webAddresses[0]).toMatchObject({
			auth: "login",
			routeId: "bbbbbbbbbbbb",
		});
	});

	test("publishing_set cannot set it or take it off", async () => {
		const reg = registryOf(settingsTools);
		// setting it: no action and no custom app takes `login`
		expect(() =>
			riskOf(reg, "publishing_set", {
				action: "stack_internal_update",
				name: "web",
				id: "slot1",
				auth: "login",
			}),
		).toThrow();
		for (const name of ["custom_app_add", "custom_app_edit"])
			expect(() =>
				riskOf(reg, name, {
					id: "aaaaaaaaaaaa",
					title: "NAS",
					url: "http://192.168.1.50",
					route: { label: "nas", auth: "login" },
				}),
			).toThrow(/auth/);
		// taking it off: the server changes a `login` address only with `widen`, which the tool refuses to carry
		const { caller, calls } = publishingCaller();
		const off = {
			action: "stack_internal_update",
			name: "web",
			id: "slot1",
			auth: "none",
		};
		expect(
			await failure(() =>
				callTool(
					reg,
					"publishing_set",
					{ ...off, widen: true },
					toolCtx(caller),
				),
			),
		).toBe("These fields do not belong to stack_internal_update: widen.");
		expect(calls.updateInternal).not.toHaveBeenCalled();
		await callTool(reg, "publishing_set", off, toolCtx(caller));
		expect(calls.updateInternal.mock.calls[0]?.[0]).not.toHaveProperty("widen");
	});

	test("input that is not a call of this tool never parses", async () => {
		for (const bad of [
			{},
			{ action: "stack_expose" },
			{ action: "stack_internal_add", access: "any" },
			{ action: "stack_lan_access", port: "80" },
			"stack_lan_access",
			null,
		])
			await expect(run(bad)).rejects.toThrow();
	});

	test("publishing_get shows the exposure of a stack or a machine, without secrets, and wants one of them", async () => {
		const reg = registryOf(settingsTools);
		const ctx = toolCtx(publishingCaller().caller);
		const stack = JSON.parse(
			(await callTool(reg, "publishing_get", { stack: "web" }, ctx)).result
				.text,
		);
		expect(stack.internalNames[0]).toMatchObject({
			id: "slot1",
			label: "nas",
			access: { kind: "lan" },
		});
		expect(stack.publicNames[0]).toMatchObject({
			hostname: "app.example.test",
			access: "public",
		});
		const machine = JSON.parse(
			(await callTool(reg, "publishing_get", { machine: "vm1" }, ctx)).result
				.text,
		);
		expect(machine.webAddresses[0]).toMatchObject({ slot: "a1", label: "pi" });
		expect(
			(await callTool(reg, "publishing_get", { stack: "web" }, ctx)).risk,
		).toBe("read");
		expect(await failure(() => callTool(reg, "publishing_get", {}, ctx))).toBe(
			"Give either stack or machine.",
		);
		expect(
			await failure(() =>
				callTool(reg, "publishing_get", { stack: "a", machine: "b" }, ctx),
			),
		).toBe("Give either stack or machine.");
	});
});
