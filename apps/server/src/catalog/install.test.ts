import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import {
	type AddressInput,
	catalogVersion,
	type InstallInput,
	NeoError,
	stackItemId,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { directPorts } from "../app-login/ports.js";
import { writeAudit } from "../auth/audit.js";
import { CloudflareService } from "../cloudflare/service.js";
import type { Context } from "../context.js";
import {
	publicHostname,
	setting,
	stackExposure,
	stackOrigin,
} from "../db/schema.js";
import { Gateway } from "../gateway/service.js";
import { catalogFolderJob } from "../jobs/kinds/catalog-folder.js";
import type { JobImpl } from "../jobs/service.js";
import { Publishing } from "../publishing/service.js";
import { appRouter } from "../routers/index.js";
import { ProxyIpam } from "../stacks/ipam.js";
import {
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { checkoutIcons, fetchCoolify } from "./fetch.js";
import { CHOWN_SAME_FOLDER } from "./new-folders.js";
import { CatalogService } from "./service.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const EMAIL = "owner@example.org";
const PASSWORD = "typed-by-the-owner-7f3a";

let h: StackHarness;
let fake: FakeCloudflare;
let gateway: Gateway;
let publishing: Publishing;
let cloudflare: CloudflareService;
let catalog: CatalogService;
let srv: string;
let backups: {
	enabled: [string, boolean][];
	binds: unknown[];
	checked: string[];
	/** A folder the check of the backups refuses. */
	refuse: string | null;
};
let features: string[];
/** Whether the gateway serves a valid certificate. */
let certificate: boolean;

beforeEach(async () => {
	h = stackHarness({ kinds: [catalogFolderJob as JobImpl<unknown>] });
	srv = join(h.dirs.base, "srv");
	mkdirSync(srv);
	backups = { enabled: [], binds: [], checked: [], refuse: null };
	features = ["docker", "gateway"];
	certificate = false;
	fake = await startFakeCloudflare({ zones: [BASE], tokens: { [TOKEN]: {} } });
	gateway = new Gateway({
		// the sign-in host is there; whether an app is given its sign-in is the feature's and the certificate's say
		appLoginSocket: "/run/neo/app-login.sock",
		db: h.db,
		clock: () => h.now.value,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(h.dirs.base, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () =>
			certificate
				? {
						issuer: "Test CA",
						notAfter: h.now.value + 90 * 86_400_000,
						sans: [`*.lab.${BASE}`],
					}
				: null,
	});
	await gateway.configure({ names: { base: BASE, sub: "lab" }, token: TOKEN });
	publishing = new Publishing({
		db: h.db,
		stacks: h.service,
		gateway,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		docker: h.host.docker,
		clock: () => h.now.value,
		proxySubnet: "172.30.0.0/16",
		lanSubnet: "172.29.0.0/16",
		lanIp: () => "192.168.1.50",
		tunnel: { port: 8444, ingressPort: 8091 },
		onError: () => {},
	});
	publishing.start();
	cloudflare = new CloudflareService({
		db: h.db,
		secrets: h.secrets,
		clock: () => h.now.value,
		gateway: { names: () => gateway.names() },
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: h.service.store,
		services: async (name) =>
			(await h.service.get(name))?.services.map((s) => s.name) ?? [],
		sleep: async () => {},
		audit: (action, target) =>
			writeAudit(h.db, h.now.value, {
				action,
				...(target ? { target } : {}),
			}),
		onError: () => {},
	});
	publishing.hostnameCleanup = (id) => cloudflare.removeForStack(id);
	await cloudflare.setToken(TOKEN);
	await cloudflare.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["owner@example.test"],
	});
	await cloudflare.createTunnel("neo-host");
	const source = { dir: "", mock: true };
	catalog = new CatalogService({
		db: h.db,
		clock: () => h.now.value,
		fetch: () =>
			fetchCoolify({
				...source,
				exec: async () => {
					throw new Error("no git in a test");
				},
			}),
		icon: checkoutIcons(source),
		validate: (input, o) => h.service.validate(input, o),
		onError: () => {},
	});
	await catalog.refresh();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await catalog.stop();
	cloudflare.stop();
	publishing.stop();
	gateway.stop();
	await fake.close();
	await h.close();
});

function context(over: Record<string, unknown> = {}): Context {
	return {
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		peer: "127.0.0.1",
		network: "lan",
		services: {
			catalog,
			stacks: h.service,
			jobs: h.jobs,
			publishing,
			gateway,
			cloudflare,
			apiTokens: { isActive: () => true },
			dockerBackups: {
				configured: () => true,
				// like the real one: each must be a bind mount of the stack as it is now
				checkBinds: async (name: string, binds: { source: string }[]) => {
					const stack = await h.service.get(name);
					const mounted = stack?.services.flatMap((s) =>
						s.mounts.map((m) => m.source),
					);
					for (const { source } of binds) {
						backups.checked.push(source);
						if (!mounted?.includes(source) || source === backups.refuse)
							throw new NeoError("INVALID", `${source}: not for a backup`);
					}
				},
				setBindMounts: (_id: string, binds: unknown[]) => {
					backups.binds.push(...binds);
				},
			},
			backupItems: {
				// like the real one, by stack id: the stack is not deployed yet and so is no backup item yet
				setStackEnabled: async (stackId: string, on: boolean) => {
					backups.enabled.push([stackItemId(stackId), on]);
				},
			},
		},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			host: h.host,
			auth: { isActive: () => true, anyLive: () => true },
			config: { features },
			catalog: { localRoot: srv },
			stacks: { lanIp: "192.168.1.50" },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		refusal: () => undefined,
		...over,
	} as unknown as Context;
}
const caller = (ctx: Context = context()) => appRouter.createCaller(ctx);

const home: AddressInput = {
	type: "home",
	label: "gallery",
	service: "gallery",
	port: 3000,
	reach: "both",
	signIn: true,
};
const pub: AddressInput = {
	type: "public",
	domain: `photos.${BASE}`,
	service: "gallery",
	port: 3000,
	access: "email",
	emails: [EMAIL],
};
const direct: AddressInput = {
	type: "direct",
	hostPort: 3300,
	service: "gallery",
	port: 3000,
};

/** The `version` a preview of that app shows now: what the ticks are given for. */
const shownVersion = (key: string): string | undefined => {
	try {
		return catalogVersion(catalog.installable(key));
	} catch {
		return undefined;
	}
};

const input = (over: Partial<InstallInput> = {}): InstallInput => ({
	opId: opId(),
	key: "coolify.demo-gallery",
	name: "gallery",
	values: { ADMIN_EMAIL: EMAIL, TITLE: PASSWORD },
	folders: [],
	addresses: [],
	primary: null,
	acknowledge: [],
	backup: true,
	version: shownVersion(over.key ?? "coolify.demo-gallery"),
	...over,
});

const rows = () => ({
	stacks: h.service.store.list().map((s) => s.name),
	names: h.db.select().from(stackExposure).all(),
	hostnames: h.db.select().from(publicHostname).all(),
	origins: h.db.select().from(stackOrigin).all(),
	routes: gateway.routes().map((r) => r.label),
});
const NOTHING = {
	stacks: [],
	names: [],
	hostnames: [],
	origins: [],
	routes: [],
};
const auditRows = () =>
	h.db.$client.prepare("select action, target from audit").all() as {
		action: string;
		target: string | null;
	}[];

/** The deploy job's end, with what it said when it failed. */
async function deployed(jobId: string) {
	await h.jobs.ended(jobId);
	const view = h.jobs.get(jobId);
	// a job that waits for the owner ends well and installs nothing
	expect(view?.result?.result).not.toBe("needs-approval");
	if (view?.state === "failed")
		console.log(h.jobs.logLines(jobId, 0, 200, true).lines, view.message);
	return view;
}

describe("catalog.install", () => {
	test("a name neod keeps for its login method is refused before anything is made, and given once that is gone", async () => {
		const id = "0".repeat(32);
		h.db
			.insert(setting)
			.values({
				key: "signin-cloudflare-method",
				value: {
					clientId: "app",
					accountId: fake.accountId,
					idpId: id,
					name: "neod neo-host",
					host: `photos.${BASE}`,
					machine: "this",
				},
				updatedAt: 1,
			})
			.run();
		fake.idps.push({ id, name: "neod", type: "oidc", config: {} });

		await expect(
			caller().catalog.install(input({ addresses: [pub] })),
		).rejects.toThrow("Remove the login method from Cloudflare first");
		expect(rows()).toEqual(NOTHING);

		fake.idps.pop();
		const result = await caller().catalog.install(
			input({ addresses: [pub] }),
		);
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
	});

	test("installs with a home, a public and a direct address", async () => {
		const folder = join(srv, "data/gallery");
		const result = await caller().catalog.install(
			input({
				folders: [{ id: "gallery:/usr/src/photos", path: folder }],
				addresses: [home, pub, direct],
				primary: 1,
				// the test's folder is not under a real root
				acknowledge: ["bind_outside_roots"],
			}),
		);
		expect(result.name).toBe("gallery");
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		const row = h.service.store.byName("gallery");
		expect(row?.direct).toEqual({
			service: "gallery",
			containerPort: 3000,
			hostPort: 3300,
		});
		expect(rows().names).toMatchObject([
			{ label: "gallery", access: { kind: "any" }, auth: "neo" },
		]);
		expect(rows().hostnames).toMatchObject([
			{
				hostname: `photos.${BASE}`,
				access: { mode: "access", emails: [EMAIL] },
			},
		]);
		expect(rows().origins).toMatchObject([
			{ stackId: row?.id, key: "coolify.demo-gallery" },
		]);
		expect(await h.service.composeText(row as never)).toContain(folder);
		expect(h.service.env.reveal("gallery", "SERVICE_URL_GALLERY")).toBe(
			`https://photos.${BASE}`,
		);
		expect(backups.enabled).toEqual([[stackItemId(row?.id ?? ""), true]]);
		expect(backups.binds).toEqual([{ source: folder, enabled: true }]);
		expect(auditRows().map((a) => `${a.action} ${a.target}`)).toEqual(
			expect.arrayContaining([
				"stack.create gallery",
				"stack.publishing.internal gallery gallery",
				`stack.publishing.hostname-add photos.${BASE}`,
				"stack.publishing.direct gallery 3300",
				"stack.deploy gallery r1 acknowledged bind_outside_roots",
				// the backup switch, as by hand in Backups
				`backup.item.config ${stackItemId(row?.id ?? "")}`,
				`backup.item.enable ${stackItemId(row?.id ?? "")}`,
				"catalog.install gallery coolify.demo-gallery",
			]),
		);
		expect(
			(await caller().catalog.list()).apps.find((a) => a.installed)?.key,
		).toBe("coolify.demo-gallery");
	});

	test("without addresses, and the backup switch off", async () => {
		const result = await caller().catalog.install(input({ backup: false }));
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		const row = h.service.store.byName("gallery");
		expect(rows()).toMatchObject({ names: [], hostnames: [] });
		expect(h.service.env.reveal("gallery", "SERVICE_URL_GALLERY")).toBe(
			"http://gallery:3000",
		);
		expect(backups.enabled).toEqual([[stackItemId(row?.id ?? ""), false]]);
		expect(backups.binds).toEqual([]);
		expect(auditRows()).toContainEqual({
			action: "backup.item.disable",
			target: stackItemId(row?.id ?? ""),
		});
	});

	test("the same opId installs once", async () => {
		const once = input({ addresses: [home] });
		const [a, b] = await Promise.all([
			caller().catalog.install(once),
			caller().catalog.install(once),
		]);
		expect(a).toEqual(b);
		expect(rows().stacks).toEqual(["gallery"]);
		expect(rows().names).toHaveLength(1);
	});

	test.each([
		["an unknown app", { key: "coolify.nope" }, /not in the catalog/],
		["a manual app", { key: "coolify.signed-keys", values: {} }, /by hand/],
		["a missing required value", { values: {} }, /./],
		[
			"an unknown setting",
			{ values: { ADMIN_EMAIL: EMAIL, NOPE: "1" } },
			/NOPE/,
		],
		[
			"a folder outside the places",
			{ folders: [{ id: "gallery:/usr/src/photos", path: "/etc" }] },
			/not a folder in one of the places/,
		],
		[
			"a domain outside the account",
			{ addresses: [{ ...pub, domain: "photos.other.net" }] },
			/not in your Cloudflare account/,
		],
		[
			"the bare domain",
			{ addresses: [{ ...pub, domain: BASE }] },
			/not in your Cloudflare account/,
		],
		[
			"a name two levels deep",
			{ addresses: [{ ...pub, domain: `a.b.${BASE}` }] },
			/directly under/,
		],
		[
			"a service the app does not have",
			{ addresses: [{ ...home, service: "nope" }] },
			/no service/,
		],
		[
			"a port of neod",
			{ addresses: [{ ...direct, hostPort: 8080 }] },
			/used by neo/,
		],
		[
			"the same home name twice",
			{ addresses: [home, home] },
			/twice|already in use/,
		],
	])("refuses %s and creates nothing", async (_what, over, message) => {
		await expect(
			caller().catalog.install(input(over as never)),
		).rejects.toThrow(message);
		expect(rows()).toEqual(NOTHING);
	});

	test("refuses a name, a home name or a port that is taken", async () => {
		await caller().catalog.install(input({ addresses: [home, direct] }));
		const before = rows();
		for (const [over, message] of [
			[{}, /already exists/],
			[{ name: "two", addresses: [home] }, /already in use/],
			[{ name: "two", addresses: [direct] }, /already the direct port/],
		] as const)
			await expect(
				caller().catalog.install(input(over as never)),
			).rejects.toThrow(message);
		expect(rows()).toEqual(before);
	});

	test("refuses a public name that is in use or reserved before anything is made", async () => {
		await caller().catalog.install(input({ addresses: [pub] }));
		const before = rows();
		const audited = auditRows().length;
		for (const [domain, message] of [
			[`photos.${BASE}`, /already in use/],
			[`neo.${BASE}`, /reserved/],
		] as const)
			await expect(
				caller().catalog.install(
					input({ name: "two", addresses: [{ ...pub, domain }] }),
				),
			).rejects.toThrow(message);
		expect(rows()).toEqual(before);
		// not made and removed again: nothing happened at all
		expect(auditRows()).toHaveLength(audited);
	});

	test("a failure in the third address removes the first two and the stack", async () => {
		vi.spyOn(publishing, "setDirect").mockRejectedValue(
			new Error("the port broke"),
		);
		await expect(
			caller().catalog.install(input({ addresses: [home, pub, direct] })),
		).rejects.toThrow();
		expect(rows()).toEqual(NOTHING);
		expect([...fake.records.values()].flat()).toEqual(
			expect.not.arrayContaining([
				expect.objectContaining({ name: `photos.${BASE}` }),
			]),
		);
		// and the name is free to try again
		vi.restoreAllMocks();
		const again = await caller().catalog.install(
			input({ addresses: [home, pub, direct] }),
		);
		expect((await deployed(again.jobId))?.state).toBe("succeeded");
	});

	const names = () => rows().names.map((n) => `${n.label} ${n.auth}`);
	const installed = async (addresses: AddressInput[]) => {
		const result = await caller().catalog.install(input({ addresses }));
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		return result;
	};

	test("a new app asks for sign-in with neod when that is offered", async () => {
		features.push("app-login");
		certificate = true;
		await installed([home]);
		expect(names()).toEqual(["gallery login"]);
		await waitFor(
			() =>
				gateway
					.routes()
					.some((r) => r.label === "gallery" && r.auth === "login"),
			"the route with sign-in",
			20_000,
		);
	});

	test.each([
		["without the feature", false, true],
		["without a certificate", true, false],
	])(
		"%s it opens in the desktop only, as before",
		async (_what, on, served) => {
			if (on) features.push("app-login");
			certificate = served;
			await installed([home]);
			expect(names()).toEqual(["gallery neo"]);
		},
	);

	test("an address without sign-in stays without it", async () => {
		features.push("app-login");
		certificate = true;
		await installed([{ ...home, signIn: false }]);
		expect(names()).toEqual(["gallery none"]);
	});

	const openName: AddressInput = {
		...home,
		label: "open-gallery",
		signIn: false,
	};
	const anyone: AddressInput = { ...pub, access: "anyone", emails: [] };
	const tail = " and lets visitors in without it. Install without it.";
	const later = " It can be added later in the stack's Publishing tab";
	/** What stands beside the sign-in, and the words the install is refused with. */
	const BESIDE: [string, AddressInput, string][] = [
		[
			"a direct port",
			direct,
			`The direct port 3300 stands beside the sign-in with neod${tail}${later}, with your password.`,
		],
		[
			"a home name without sign-in",
			openName,
			`The address open-gallery.lab.${BASE} stands beside the sign-in with neod${tail}${later}, with your password.`,
		],
		[
			"a public address for anyone",
			anyone,
			`The public address photos.${BASE} stands beside the sign-in with neod${tail}${later}.`,
		],
	];
	const ORDERS = BESIDE.flatMap(([what, other, message]) => [
		[`${what}, after the sign-in`, [home, other], message] as const,
		[`${what}, before the sign-in`, [other, home], message] as const,
	]);
	/** An install that would leave something of every kind behind: a stack, a folder, names, a port. */
	const asked = (addresses: AddressInput[]) =>
		input({
			addresses,
			folders: [
				{ id: "gallery:/usr/src/photos", path: join(srv, "data/gallery") },
			],
			acknowledge: ["bind_outside_roots"],
		});
	const nothingLeft = () => {
		expect(rows()).toEqual(NOTHING);
		expect(existsSync(join(srv, "data"))).toBe(false);
		expect(
			auditRows().filter((a) => !a.action.startsWith("cloudflare")),
		).toEqual([]);
		expect([...fake.records.values()].flat()).toEqual(
			expect.not.arrayContaining([
				expect.objectContaining({ name: `photos.${BASE}` }),
			]),
		);
	};

	test.each(ORDERS)(
		"%s: refused before anything is made",
		async (_what, addresses, message) => {
			features.push("app-login");
			certificate = true;
			await expect(
				caller().catalog.install(asked([...addresses])),
			).rejects.toMatchObject({ code: "BAD_REQUEST", message });
			nothingLeft();
		},
	);

	test.each(ORDERS)(
		"%s: neither a token nor the Assistant installs it",
		async (_what, addresses) => {
			features.push("app-login");
			certificate = true;
			for (const over of [
				{ apiToken: { id: "t1" } },
				{ session: { id: "s1", ownerId: "owner", tokenId: "t1" } },
				{ assistant: { run: "r1" } },
			])
				await expect(
					caller(context(over)).catalog.install(asked([...addresses])),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
			nothingLeft();
		},
	);

	test("beside the sign-in of one service, a port of another is refused too, and later asks no password", async () => {
		features.push("app-login");
		certificate = true;
		await expect(
			caller().catalog.install(
				asked([home, { ...direct, service: "db", port: 5432 }]),
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: `The direct port 3300 stands beside the sign-in with neod${tail}${later}.`,
		});
		nothingLeft();
	});

	test("a public address for named people has a sign-in of its own and goes in beside", async () => {
		features.push("app-login");
		certificate = true;
		await installed([home, pub]);
		expect(names()).toEqual(["gallery login"]);
		expect(rows().hostnames).toHaveLength(1);
	});

	test.each([
		["the feature off", false],
		["no certificate", true],
	])(
		"with %s there is no sign-in of neod to stand beside: all goes in",
		async (_what, on) => {
			if (on) features.push("app-login");
			await installed([home, openName, direct]);
			expect(names().sort()).toEqual(["gallery neo", "open-gallery none"]);
			expect(h.service.store.byName("gallery")?.direct).toMatchObject({
				hostPort: 3300,
			});
		},
	);

	test("a port the app's own file publishes is not open beside the sign-in", async () => {
		features.push("app-login");
		certificate = true;
		const result = await caller().catalog.install(
			input({
				key: "coolify.web-server",
				name: "web",
				values: {},
				addresses: [{ ...home, label: "web", service: "web", port: 80 }],
			}),
		);
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		const row = h.service.store.byName("web");
		expect(await h.service.composeText(row as never)).toContain("8022:22");
		expect(names()).toEqual(["web login"]);
		// neod's override file takes every port of the app's own file away
		expect(directPorts(h.db, { kind: "stack", id: row?.id ?? "" })).toEqual({
			seen: true,
			ports: [],
		});
	});

	test("a risk that is not confirmed leaves no stack", async () => {
		const socket = { key: "coolify.docker-panel", name: "panel", values: {} };
		await expect(caller().catalog.install(input(socket))).rejects.toThrow(
			/docker_socket/,
		);
		expect(rows()).toEqual(NOTHING);
		const { risks } = await caller().catalog.preview({
			...socket,
			folders: [],
		});
		const result = await caller().catalog.install(
			input({ ...socket, acknowledge: risks }),
		);
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
	});

	describe("a setting the template leaves empty", () => {
		// the app as the catalog has it, with the title a setting whose default is empty
		beforeEach(() => {
			const real = catalog.installable.bind(catalog);
			vi.spyOn(catalog, "installable").mockImplementation((key) => {
				const app = real(key);
				return {
					...app,
					fields: app.fields.map((f) =>
						f.key === "TITLE"
							? { ...f, default: null, emptyNeedsConfirm: true }
							: f,
					),
				};
			});
		});
		const without = { ADMIN_EMAIL: EMAIL };

		test("an empty value that the owner did not confirm is refused and leaves nothing", async () => {
			await expect(
				caller().catalog.install(input({ values: without })),
			).rejects.toThrow(/Title is empty/);
			await expect(
				caller().catalog.install(
					input({
						values: { ...without, TITLE: "" },
						confirmedEmpty: ["OTHER"],
					}),
				),
			).rejects.toThrow(/Title is empty/);
			expect(rows()).toEqual(NOTHING);
			await expect(
				caller().catalog.preview({
					key: "coolify.demo-gallery",
					name: "gallery",
					values: without,
					folders: [],
				}),
			).rejects.toThrow(/Title is empty/);
		});

		test("an empty value the owner confirmed installs", async () => {
			const result = await caller().catalog.install(
				input({ values: without, confirmedEmpty: ["TITLE"] }),
			);
			expect((await deployed(result.jobId))?.state).toBe("succeeded");
		});

		test("a value installs without a confirmation", async () => {
			const result = await caller().catalog.install(
				input({ values: { ...without, TITLE: "Mine" } }),
			);
			expect((await deployed(result.jobId))?.state).toBe("succeeded");
		});
	});

	describe("a desktop with no login of its own", () => {
		beforeEach(() => {
			const real = catalog.installable.bind(catalog);
			vi.spyOn(catalog, "installable").mockImplementation((key) => ({
				...real(key),
				desktop: true,
			}));
		});
		const open: [string, AddressInput][] = [
			["a home address without sign-in", { ...home, signIn: false }],
			["a direct port", direct],
			["a public address for anyone", { ...pub, access: "anyone", emails: [] }],
		];

		test.each(open)(
			"%s is refused without the owner's word, and leaves nothing",
			async (_, address) => {
				await expect(
					caller().catalog.install(input({ addresses: [address], primary: 0 })),
				).rejects.toThrow(/no login of its own/);
				await expect(
					caller().catalog.install(
						input({
							addresses: [address],
							primary: 0,
							desktopAcknowledged: false,
						}),
					),
				).rejects.toThrow(/no login of its own/);
				expect(rows()).toEqual(NOTHING);
			},
		);

		test.each(open)(
			"%s installs when the owner confirmed",
			async (_, address) => {
				const result = await caller().catalog.install(
					input({
						addresses: [address],
						primary: 0,
						desktopAcknowledged: true,
					}),
				);
				expect((await deployed(result.jobId))?.state).toBe("succeeded");
				// the owner's word leaves a trace: ids only, no values
				expect(
					auditRows().filter((a) => a.action === "catalog.desktop-confirmed"),
				).toEqual([
					{
						action: "catalog.desktop-confirmed",
						target: "gallery coolify.demo-gallery",
					},
				]);
			},
		);

		test("a home address with sign-in, a protected public address, and no address need no confirmation", async () => {
			for (const [name, addresses] of [
				["gallery", [home]],
				["gallery-2", [{ ...pub, domain: `two.${BASE}` }]],
				["gallery-3", []],
			] as const) {
				const result = await caller().catalog.install(
					input({
						name,
						addresses: addresses.map((a) =>
							a.type === "home" ? { ...a, label: name } : a,
						),
						primary: addresses.length > 0 ? 0 : null,
					}),
				);
				expect((await deployed(result.jobId))?.state).toBe("succeeded");
			}
			// no word was needed, so none is written
			expect(
				auditRows().filter((a) => a.action === "catalog.desktop-confirmed"),
			).toEqual([]);
		});

		test("an app that is no desktop opens to anyone without a word", async () => {
			vi.restoreAllMocks();
			const result = await caller().catalog.install(
				input({ addresses: [direct], primary: 0 }),
			);
			expect((await deployed(result.jobId))?.state).toBe("succeeded");
		});
	});

	test("an API token and the Assistant are refused", async () => {
		for (const over of [
			{ apiToken: { id: "t1" } },
			{ session: { id: "s1", ownerId: "owner", tokenId: "t1" } },
			{ assistant: { run: "r1" } },
		])
			await expect(
				caller(context(over)).catalog.install(input()),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(rows()).toEqual(NOTHING);
	});

	test("a network that may not change backups installs, but cannot switch the backup off", async () => {
		const policy = structuredClone(PRESET);
		// Tailscale may use Docker here, but Settings (where backups are) only to look
		policy.levels.docker.tailscale = "full";
		policy.levels.settings.tailscale = "view";
		const away = () => caller(context({ network: "tailscale" }));
		writePolicy(h.db, policy, "owner", h.now.value);
		await expect(
			away().catalog.install(input({ backup: false })),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(rows()).toEqual(NOTHING);
		expect(backups.enabled).toEqual([]);
		const result = await away().catalog.install(input());
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
	});

	test("a network without publishing may install only without addresses", async () => {
		const policy = structuredClone(PRESET);
		policy.levels.publishing.lan = "view";
		writePolicy(h.db, policy, "owner", h.now.value);
		await expect(
			caller().catalog.install(input({ addresses: [home] })),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(rows()).toEqual(NOTHING);
		await caller().catalog.install(input());
		expect(rows().stacks).toEqual(["gallery"]);
	});

	test("no value the owner typed or neod made is in the job log or the audit", async () => {
		const result = await caller().catalog.install(
			input({ values: { ADMIN_EMAIL: PASSWORD }, addresses: [pub] }),
		);
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		const secrets = [
			PASSWORD,
			h.service.env.reveal("gallery", "SERVICE_PASSWORD_POSTGRES"),
			h.service.env.reveal("gallery", "SERVICE_HEX_32_SESSION"),
		];
		expect(secrets.every((s) => s.length >= 16)).toBe(true);
		const { lines } = h.jobs.logLines(result.jobId, 0, 2000, true);
		const said = JSON.stringify([lines, auditRows(), h.jobs.get(result.jobId)]);
		expect(lines.length).toBeGreaterThan(0);
		for (const secret of secrets.slice(1)) expect(said).not.toContain(secret);
		expect(JSON.stringify(auditRows())).not.toContain(PASSWORD);
	});
});

describe("catalog.makeFolder", () => {
	test("makes a folder below a listed location and audits it", async () => {
		await expect(
			caller().catalog.makeFolder({ location: "local", rel: "data/gallery" }),
		).resolves.toEqual({ path: join(srv, "data/gallery") });
		expect(auditRows().map((a) => `${a.action} ${a.target}`)).toContain(
			`catalog.folder ${join(srv, "data/gallery")}`,
		);
	});

	test.each([
		["an unknown location", { location: "nas:nope", rel: "a" }],
		["a path that leaves it", { location: "local", rel: "../a" }],
		["an absolute path", { location: "local", rel: "/etc/a" }],
		["a variable", { location: "local", rel: "a$b" }],
	])("refuses %s", async (_what, over) => {
		await expect(caller().catalog.makeFolder(over)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("an API token is refused", async () => {
		await expect(
			caller(context({ apiToken: { id: "t1" } })).catalog.makeFolder({
				location: "local",
				rel: "a",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

/** The catalog as shipped, with one more template, `loader`. */
async function serve(loader: string) {
	const shipped = await fetchCoolify({
		dir: "",
		mock: true,
		exec: async () => {
			throw new Error("no git in a test");
		},
	});
	await catalog.stop();
	catalog = new CatalogService({
		db: h.db,
		clock: () => h.now.value,
		fetch: async () => ({
			...shipped,
			templates: [...shipped.templates, { file: "loader.yaml", text: loader }],
		}),
		icon: async () => null,
		validate: (i, o) => h.service.validate(i, o),
		onError: () => {},
	});
	await catalog.refresh();
}

describe("catalog.install: the folder of the owner's files", () => {
	const LOADER = `# port: 8080
services:
  loader:
    image: nginx:1.27-alpine
    environment:
      - PUID=1000
      - PGID=100
    volumes:
      - loader-config:/config
      - loader-downloads:/downloads
`;
	const usual = () => join(srv, "loader/loader-downloads");

	beforeEach(() => serve(LOADER));

	const install = (id: "downloads" | "config", path: string) =>
		caller().catalog.install(
			input({
				key: "coolify.loader",
				name: "loader",
				values: {},
				folders: [{ id: `loader:/${id}`, path }],
				// the test's folder is not under a real root
				acknowledge: ["bind_outside_roots"],
			}),
		);
	const ran = () => vi.spyOn(h.host.docker, "runOnce");
	const idOf = (path: string) => {
		const { dev, ino } = statSync(path, { bigint: true });
		return `${dev}:${ino}`;
	};

	test("a default folder that this install made belongs to the app's user: only itself, once", async () => {
		const run = ran();
		const result = await install("downloads", usual());
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		expect(statSync(usual()).isDirectory()).toBe(true);
		expect(run.mock.calls.map(([spec]) => spec)).toMatchObject([
			// the image is there before anything is made
			{ entrypoint: "true", mounts: [], network: "none" },
			{
				entrypoint: "sh",
				// only while what is mounted is still the folder neo made
				args: ["-c", CHOWN_SAME_FOLDER, "sh", idOf(usual()), "1000:100"],
				mounts: [
					{
						type: "bind",
						source: usual(),
						target: "/neo-folder",
						readOnly: false,
					},
				],
				network: "none",
			},
		]);
		// nothing that would run again at a later deploy
		const row = h.service.store.byName("loader");
		expect(await h.service.composeText(row as never)).not.toContain(
			"/neo-folder",
		);
		expect(auditRows()).toContainEqual({
			action: "catalog.folder",
			target: usual(),
		});
	});

	test("a folder that was there is never touched", async () => {
		mkdirSync(usual(), { recursive: true });
		const run = ran();
		await install("downloads", usual());
		expect(run).not.toHaveBeenCalled();
	});

	test("a folder of the owner's own choosing is made, and keeps neod's owner", async () => {
		const run = ran();
		await install("downloads", join(srv, "mine"));
		expect(statSync(join(srv, "mine")).isDirectory()).toBe(true);
		expect(run).not.toHaveBeenCalled();
	});

	test("app data that the owner moved to a folder is not re-owned", async () => {
		const run = ran();
		await install("config", join(srv, "loader/loader-config"));
		expect(run).not.toHaveBeenCalled();
	});

	test("when the image cannot be had, nothing is made", async () => {
		ran().mockResolvedValue({ code: 125 });
		await expect(install("downloads", usual())).rejects.toThrow();
		expect(existsSync(usual())).toBe(false);
		expect(rows()).toEqual(NOTHING);
	});
});

describe("catalog.install: folders in the backups", () => {
	const chosen = () => ({
		folders: [{ id: "gallery:/usr/src/photos", path: join(srv, "photos") }],
		// the test's folder is not under a real root
		acknowledge: ["bind_outside_roots" as const],
	});

	test("needs the right that switching them on by hand needs", async () => {
		const policy = structuredClone(PRESET);
		policy.levels.docker.tailscale = "full";
		policy.levels.settings.tailscale = "view";
		writePolicy(h.db, policy, "owner", h.now.value);
		await expect(
			caller(context({ network: "tailscale" })).catalog.install(
				input(chosen()),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(rows()).toEqual(NOTHING);
		expect(backups.binds).toEqual([]);
		expect(existsSync(join(srv, "photos"))).toBe(false);
	});

	test("switches on only what the check of the backups accepts", async () => {
		backups.refuse = join(srv, "photos");
		const result = await caller().catalog.install(input(chosen()));
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
		expect(backups.checked).toEqual([join(srv, "photos")]);
		expect(backups.binds).toEqual([]);
		// the app itself is in the backups all the same
		expect(backups.enabled).toHaveLength(1);
	});
});

describe("catalog.install: what a failed or half-done install leaves", () => {
	const LOADER = `# port: 8080
services:
  loader:
    image: nginx:1.27-alpine
    environment:
      - PUID=1000
      - PGID=100
    volumes:
      - loader-config:/config
      - loader-downloads:/downloads
`;
	const usual = () => join(srv, "loader/loader-downloads");

	beforeEach(() => serve(LOADER));

	const install = () =>
		caller().catalog.install(
			input({
				key: "coolify.loader",
				name: "loader",
				values: {},
				folders: [{ id: "loader:/downloads", path: usual() }],
				acknowledge: ["bind_outside_roots"],
			}),
		);
	/** The deploy cannot start, once: everything before it has happened. */
	const failDeploy = (before: () => void = () => {}) =>
		vi.spyOn(h.service, "deploy").mockImplementationOnce(async () => {
			before();
			throw new NeoError("UNAVAILABLE", "no deploy today");
		});

	test("the empty folders it made are removed, so the next try makes and gives them again", async () => {
		failDeploy();
		await expect(install()).rejects.toThrow(/no deploy today/);
		expect(existsSync(join(srv, "loader"))).toBe(false);
		expect(existsSync(srv)).toBe(true);
		const run = vi.spyOn(h.host.docker, "runOnce");
		await install();
		expect(run.mock.calls.map(([spec]) => spec.entrypoint)).toEqual([
			"true",
			"sh",
		]);
	});

	test("a folder with something in it stays", async () => {
		failDeploy(() => writeFileSync(join(usual(), "file"), "x"));
		await expect(install()).rejects.toThrow();
		expect(existsSync(join(usual(), "file"))).toBe(true);
	});

	test("a folder that was there before stays", async () => {
		mkdirSync(join(srv, "loader"));
		failDeploy();
		await expect(install()).rejects.toThrow();
		expect(existsSync(usual())).toBe(false);
		expect(existsSync(join(srv, "loader"))).toBe(true);
	});

	test.each([
		["the change fails", async () => ({ code: 1 })],
		[
			"docker cannot run it",
			async () => {
				throw new NeoError("UNAVAILABLE", "docker run failed");
			},
		],
	])("the install goes on and says so when %s", async (_, chown) => {
		vi.spyOn(h.host.docker, "runOnce").mockImplementation(async (spec) =>
			spec.entrypoint === "sh" ? chown() : { code: 0 },
		);
		const result = await install();
		expect(result.warnings).toEqual([
			`${usual()} could not be given to the app's user (1000:100). The app may be unable to write there: change the folder's owner.`,
		]);
		expect((await deployed(result.jobId))?.state).toBe("succeeded");
	});

	test("an install that went well has nothing to say", async () => {
		expect((await install()).warnings).toEqual([]);
	});
});

test("a non-recommended source installs its own revision and keeps generated credentials private", async () => {
	const selected = "umbrel.notes";
	(h.host.docker as unknown as import("@neo/host").MockDocker).addRegistryImage(
		"acme/notes:2",
	);
	const secretKey = "APP_PASSWORD";
	const revision = "e".repeat(40);
	const icon = async () => null;
	const store = new CatalogService({
		db: h.db,
		clock: () => h.now.value,
		icon,
		onError: () => {},
		fetch: async () => ({
			commit: "d".repeat(40),
			icon,
			templates: [
				...(
					await fetchCoolify({
						dir: "",
						mock: true,
						exec: async () => {
							throw Error("no git");
						},
					})
				).templates,
				{
					file: "notes.yaml",
					text: "services: {notes: {image: acme/notes:1}}",
				},
			],
		}),
		additional: {
			umbrel: async () => ({
				commit: revision,
				icon,
				templates: [
					{
						file: "notes",
						text: "",
						input: {
							id: "notes",
							config: "name: Notes",
							compose:
								'services: {notes: {image: "acme/notes:2", environment: {PASSWORD: "$APP_PASSWORD"}}}',
						},
					},
				],
			}),
		},
	});
	try {
		expect((await store.refresh()).stale).toBeNull();
		expect(
			store
				.list()
				.apps.find((a) => a.key === "coolify.notes")
				?.choices?.map((c) => c.key),
		).toEqual(["coolify.notes", selected]);
		const ctx = context({
			services: { ...context().services, catalog: store },
		});
		const api = caller(ctx);
		await expect(
			api.catalog.install(
				input({ key: selected, values: { APP_PASSWORD: "client override" } }),
			),
		).rejects.toThrow();
		const { jobId } = await api.catalog.install(
			input({ key: selected, values: {} }),
		);
		expect((await deployed(jobId))?.state).toBe("succeeded");
		const password = h.service.env.reveal("gallery", secretKey);
		expect(password.length).toBeGreaterThanOrEqual(16);
		expect(rows().origins).toMatchObject([
			{
				key: selected,
				upstreamCommit: revision,
				compose: expect.stringContaining("acme/notes:2"),
			},
		]);
		expect(
			JSON.stringify([
				rows().origins,
				store.details(selected),
				auditRows(),
				h.jobs.get(jobId),
				h.jobs.logLines(jobId, 0, 2000, true),
			]),
		).not.toContain(password);
		expect(
			store.list().apps.find((a) => a.key === "coolify.notes")?.installed,
		).toBe(true);
	} finally {
		await store.stop();
	}
});

describe("catalog.install: what was looked at is what is ticked", () => {
	const ticked = (over: Partial<InstallInput> = {}) =>
		caller().catalog.install(
			input({
				folders: [{ id: "gallery:/usr/src/photos", path: join(srv, "photos") }],
				// the test's folder is not under a real root
				acknowledge: ["bind_outside_roots"],
				...over,
			}),
		);

	test("an app that changed in the store since the look installs nothing", async () => {
		await expect(ticked({ version: "older:1" })).rejects.toThrow(
			/changed in the store since you looked at it/,
		);
		expect(rows()).toEqual(NOTHING);
	});

	test("ticks without the version they were given for count for nothing", async () => {
		const result = await ticked({ version: undefined });
		await h.jobs.ended(result.jobId);
		expect(h.jobs.get(result.jobId)?.result?.result).toBe("needs-approval");
		expect(h.service.store.byName("gallery")?.deployedRev).toBeNull();
	});

	test("the preview names the version it shows", async () => {
		const preview = await caller().catalog.preview({
			key: "coolify.demo-gallery",
			name: "gallery",
			values: { ADMIN_EMAIL: EMAIL, TITLE: PASSWORD },
			folders: [],
		});
		expect(preview.version).toBe(shownVersion("coolify.demo-gallery"));
	});
});
