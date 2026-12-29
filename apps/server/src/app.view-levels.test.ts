import { randomBytes, randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { FeatureId, type Network, parseRefusal, WITHHELD } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { startFakeCloudflare } from "../../../tests/fakes/fake-cloudflare.js";
import { sessionOn } from "../test/signin.js";
import { appOfRoute, kindOfProcedure } from "./access/map.js";
import { type Policy, PRESET, writePolicy } from "./access/policy.js";
import { BEYOND_LOOKING, BY_OWN_LEVEL, LOOKING } from "./access/reads.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { createLocalExecutor } from "./files/executor.js";
import { FilesService } from "./files/service.js";
import { appRouter } from "./routers/index.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const CLOUDFLARE_TOKEN = "fake-token-of-the-local-stand-in-000000";
const LAN = "127.0.0.1";
const TAILSCALE = "100.101.102.103";

/** Every value that must not come back from a network that may only look. The seed adds the ones neod makes up. */
const MARK: Record<string, string> = {
	compose: "mk-compose-pw",
	file: "mk-stack-file",
	plain: "mk-env-plain",
	secret: "mk-env-secret",
	hook: "mk-hook-token",
	quick: "mk-quick-start",
	login: "mk-login-link",
	export: "mk-export-bytes",
	arg: "mk-build-arg",
	command: "mk-backup-command",
	registry: "mk-registry-pw",
};

/** Every app at view from Tailscale; the home network is left full. */
const VIEW: Policy = structuredClone(PRESET);
for (const app of Object.keys(VIEW.levels) as Array<keyof Policy["levels"]>)
	VIEW.levels[app].tailscale = "view";

const COMPOSE = `services:
  web:
    image: redis:7-alpine
    environment:
      DB_PASSWORD: ${MARK.compose}
      GREETING: \${GREETING}
      TOKEN: \${TOKEN}
`;

async function world() {
	// a stack deploy runs as a job that opens the database and the folders from the environment
	const home = mkdtempSync(join(tmpdir(), "neo-view-"));
	const stacks = { projects: join(home, "stacks"), state: join(home, "state") };
	const exports = join(home, "exports");
	const staging = join(home, "staging");
	for (const dir of [stacks.projects, stacks.state, exports, staging])
		mkdirSync(dir);
	const key = randomBytes(32);
	writeFileSync(join(home, "secret.key"), key.toString("hex"), { mode: 0o600 });
	vi.stubEnv("NEO_DB", join(home, "neo.db"));
	vi.stubEnv("NEO_SECRET_KEY", join(home, "secret.key"));
	vi.stubEnv("NEO_STACKS_ROOT", stacks.projects);
	vi.stubEnv("NEO_STACKS_STATE", stacks.state);
	writeFileSync(join(exports, "vm-1.qcow2"), String(MARK.export));
	// nothing of this run leaves the machine: Cloudflare is a local stand-in and any other address is refused
	const cloudflare = await startFakeCloudflare({
		zones: ["example.com"],
		tokens: { [CLOUDFLARE_TOKEN]: {} },
	});
	const realFetch = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		(input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : input);
			return url.hostname === "127.0.0.1" || url.hostname === "localhost"
				? realFetch(input, init)
				: Promise.reject(new Error("no outside connection in this test"));
		},
	);
	mkdirSync(join(home, "web"));
	writeFileSync(join(home, "web", "index.html"), "<html></html>");
	const db = openDb(join(home, "neo.db"));
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0, dataKey: key });
	let peer = LAN;
	const host = createHost({ NEO_HOST: "mock" });
	const running = host.tailscale.status.bind(host.tailscale);
	host.tailscale.status = async () => ({
		...(await running()),
		backend: "needs-login" as const,
		authUrl: `https://login.tailscale.com/a/${MARK.login}`,
	});

	const routes: string[] = [];
	const onInit = (message: unknown) => {
		const { fastify } = message as { fastify: FastifyInstance };
		fastify.addHook("onRoute", (route) => {
			// a door with its own credential is not a session's: the levels do not judge it
			if (
				[route.method].flat().includes("GET") &&
				appOfRoute("GET", route.url) !== "outside"
			)
				routes.push(route.url);
		});
	};
	subscribe("fastify.initialization", onInit);
	// the files of this run are the temporary folder: a stack is /stacks/<name> there
	mkdirSync(join(home, "home", "user"), { recursive: true });
	writeFileSync(join(home, "home", "user", "picture.png"), "png");
	// every service of the mock host, each in a folder of this run
	vi.stubEnv("NEO_HOST", "mock");
	vi.stubEnv("NEO_RESTIC_CACHE", join(home, "restic-cache"));
	vi.stubEnv("NEO_RESTORED_DIR", join(home, "restored"));
	for (const name of ["icloud", "takeout", "takeout-state"])
		mkdirSync(join(home, name));
	vi.stubEnv("NEO_ICLOUD_ROOT", join(home, "icloud"));
	vi.stubEnv("NEO_TAKEOUT_ROOT", join(home, "takeout"));
	vi.stubEnv("NEO_TAKEOUT_STATE", join(home, "takeout-state"));
	vi.stubEnv("NEO_MOCK_FILES_DIR", home);
	const app = await createApp({
		db,
		auth,
		dataKey: key,
		host,
		clock: () => T0,
		terminal: { peerAddress: (_request: IncomingMessage) => peer },
		exports: { dir: exports, stagingDir: staging },
		stacks,
		storage: { mountRoot: join(home, "nas") },
		memory: { dir: join(home, "memory") },
		gateway: {
			cloudflare: { api: cloudflare.api },
			tokenFile: join(home, "cf-dns-token"),
		},
		files: new FilesService({
			user: "user",
			maxUploadBytes: 1024 * 1024,
			executor: createLocalExecutor({
				root: home,
				home: "/home/user",
				user: "user",
			}),
		}),
		config: {
			origins: [ORIGIN],
			features: [...FeatureId.options],
			version: "1",
			cookieSecure: "false",
			webDist: join(home, "web"),
		},
	});
	await app.ready();
	unsubscribe("fastify.initialization", onInit);
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	writePolicy(db, VIEW, "owner", T0);
	const sessions = new Map<Network, ReturnType<typeof sessionOn>>();
	const session = (network: Network) => {
		let one = sessions.get(network);
		if (!one) {
			one = sessionOn(db, network, T0);
			sessions.set(network, one);
		}
		return one;
	};
	const come = (from: Network) => {
		peer = from === "lan" ? LAN : TAILSCALE;
		return session(from);
	};
	const call = async (
		from: Network,
		path: string,
		input?: unknown,
		type: "query" | "mutation" = "query",
	) => {
		const at = come(from);
		return type === "query"
			? app.inject({
					method: "GET",
					url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
					headers: { cookie: at.cookie },
				})
			: app.inject({
					method: "POST",
					url: `/trpc/${path}`,
					headers: {
						origin: ORIGIN,
						cookie: at.cookie,
						"x-neo-csrf": at.csrf,
						"content-type": "application/json",
					},
					payload: JSON.stringify(input ?? {}),
				});
	};
	/** A change from the home network, which has to work: the seed. */
	const change = async (path: string, input?: unknown) => {
		const res = await call("lan", path, input, "mutation");
		expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
		return res.json().result.data;
	};
	const read = async (path: string, input?: unknown) => {
		const res = await call("lan", path, input);
		expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
		return res.json().result.data;
	};
	const get = async (from: Network, url: string) => {
		const at = come(from);
		return app.inject({
			method: "GET",
			url,
			headers: { cookie: at.cookie, origin: ORIGIN },
		});
	};
	/** What each subscription says first, frame by frame (nothing within the wait: no frame). */
	const watch = async (
		from: Network,
		wanted: ReadonlyArray<readonly [string, unknown]>,
	): Promise<string[][]> => {
		if (app.server.address() === null)
			await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as AddressInfo;
		const at = come(from);
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: { origin: ORIGIN, cookie: at.cookie },
		});
		const said = wanted.map((): string[] => []);
		await new Promise<void>((resolve, reject) => {
			ws.once("error", reject);
			ws.on("message", (raw) => {
				const text = raw.toString();
				if (!text.startsWith("{")) return;
				const frame = JSON.parse(text) as { id?: number };
				if (frame.id !== undefined) said[frame.id - 1]?.push(text);
			});
			ws.once("open", () => {
				for (const [i, [path, input]] of wanted.entries())
					ws.send(
						JSON.stringify({
							id: i + 1,
							method: "subscription",
							params: { path, input },
						}),
					);
				setTimeout(resolve, 2000);
			});
		});
		ws.terminate();
		return said;
	};
	return {
		host,
		policy: (policy: Policy) => writePolicy(db, policy, "owner", T0),
		routes,
		call,
		change,
		read,
		get,
		watch,
		home,
		close: async () => {
			await app.close();
			db.$client.close();
			await cloudflare.close();
			vi.unstubAllGlobals();
			rmSync(home, { recursive: true, force: true });
			vi.unstubAllEnvs();
		},
	};
}

let t: Awaited<ReturnType<typeof world>>;
/** Ids the reads are asked about. */
const ids: Record<string, string> = {};

async function deployed() {
	const done = async () => {
		const jobs = (await t.read("jobs.list", { limit: 20 })) as Array<{
			state: string;
		}>;
		expect(jobs.every((job) => job.state !== "running")).toBe(true);
	};
	await vi.waitFor(done, { timeout: 30_000, interval: 100 });
}

async function seed() {
	await t.change("stacks.create", {
		opId: randomUUID(),
		name: "seeded",
		source: { kind: "inline" },
		compose: COMPOSE,
		tags: [],
		description: "",
		env: [
			{ key: "GREETING", kind: "plain", value: MARK.plain },
			{ key: "TOKEN", kind: "secret", value: MARK.secret },
		],
		internal: null,
		publicHostname: null,
		deploy: true,
		review: { acknowledge: [], riskKeys: [] },
	});
	await deployed();
	// a file beside the compose file, part of the second revision
	const detail = await t.read("stacks.get", { name: "seeded" });
	mkdirSync(join(detail.projectDir, "config"), { recursive: true });
	writeFileSync(
		join(detail.projectDir, "config", "app.env"),
		`PASSWORD=${MARK.file}\n`,
	);
	await t.change("stacks.deploy", {
		opId: randomUUID(),
		name: "seeded",
		acknowledge: [],
		riskKeys: [],
	});
	await deployed();
	await t.change("stacks.settings.update", {
		name: "seeded",
		patch: {
			// does nothing: it runs for real in the deploy below
			hooks: { pre: `: ${MARK.hook}`, post: "" },
		},
	});
	// a deploy that runs the hook: its log is among the reads
	await t.change("stacks.deploy", {
		opId: randomUUID(),
		name: "seeded",
		acknowledge: [],
		riskKeys: [],
	});
	await deployed();
	// a digest of a text that is not shown would let what stands in it be guessed
	const text = await t.read("stacks.compose.get", { name: "seeded" });
	MARK.digest = text.sha256;
	await t.change("terminal.settings.quickStarts.add", {
		id: "q1",
		name: "Mail",
		target: "host",
		command: `mail --password ${MARK.quick}`,
	});

	await t.change("imageProjects.create", { name: "built" });
	await t.change("imageProjects.update", {
		name: "built",
		dockerfile: "Dockerfile",
		buildArgs: { API_KEY: MARK.arg },
	});

	const [key] = (await t.host.remote?.scanHostKeys("example.org", 22)) ?? [];
	await t.change("backups.servers.add", {
		name: "example-server",
		address: "example.org",
		port: 22,
		user: "backup",
		trustedFingerprint: key?.fingerprint,
		projects: [
			{
				project: "authentik",
				volumes: [],
				bindMounts: [],
				stopDuringBackup: false,
				commands: { before: `echo ${MARK.command}` },
				projectDir: null,
			},
		],
	});
	const items = (await t.read("backups.items.list")) as Array<{
		id: string;
		kind: string;
	}>;
	ids.item = items.find((i) => i.kind === "server-project")?.id as string;
	const { servers } = (await t.read("backups.servers.list")) as {
		servers: Array<{ id: string }>;
	};
	ids.server = servers[0]?.id as string;
	const machines = (await t.read("machines.list")) as Array<{ name: string }>;
	ids.machine = machines[0]?.name as string;
	const jobs = (await t.read("jobs.list", { limit: 20 })) as Array<{
		id: string;
		kind: string;
	}>;
	// the newest deploy first
	ids.job = jobs.find((job) => job.kind === "stack.deploy")?.id as string;

	await t.change("docker.registries.add", {
		host: "registry.example.com",
		username: "user",
		password: MARK.registry,
		note: "",
	});
}

/** A change that asks for a fresh confirmation first. */
async function critical(path: string, input?: unknown) {
	await t.change("auth.confirm", { password: PASSWORD });
	return t.change(path, input);
}

/** One of each thing a read is asked about, so that its answer is data and not "no such thing". */
async function seedThings() {
	ids.token = (await critical("apiTokens.create", { name: "one" })).id;
	await critical("network.gateway.configure", {
		names: { base: "example.com", sub: "home" },
		token: CLOUDFLARE_TOKEN,
	});
	await critical("cloudflare.setToken", { token: CLOUDFLARE_TOKEN });
	ids.chat = (await t.change("assistant.chats.create", {})).id;
	ids.page = (
		await t.change("notes.create", {
			parentId: null,
			kind: "page",
			title: "Page",
		})
	).id;
	ids.database = (
		await t.change("notes.db.create", {
			parentId: null,
			title: "List",
			template: "todo",
		})
	).id;
	const database = await t.read("notes.db.get", { id: ids.database });
	ids.column = database.schema.columns[1].id;

	await t.change("sshKeys.generate", { name: "one" });
	const server = { address: "192.168.1.50", port: 22, user: "user" };
	const found = await t.change("sshServers.probe", server);
	ids.sshServer = (
		await critical("sshServers.add", {
			...server,
			name: "one",
			trustedFingerprint: found.hostKey.fingerprint,
			signIn: { kind: "password", password: "mock-password" },
		})
	).id;

	await t.change("storage.mounts.add", {
		spec: {
			name: "media",
			server: "192.168.1.10",
			export: "/volume1/media",
			readOnly: false,
		},
		purposes: ["iso", "backups", "docker"],
	});
	mkdirSync(join(t.home, "nas/media/neo-backups/docker"), { recursive: true });
	await t.change("backups.docker.update", {
		target: { mount: "media", folder: "neo-backups/docker" },
	});
	await t.change("backups.docker.initRepository");

	ids.speedtest = (await t.change("speedtest.run")).runId;
	await t.change("disk.scan.start", { root: "/" });
	await vi.waitFor(async () => {
		ids.scan = (await t.read("disk.latest", { root: "/" }))?.id;
		expect(ids.scan).toBeDefined();
	});
	ids.drive = (await t.read("disk.drives")).drives[0].key;
	ids.check = (
		await critical("hwcheck.start", {
			box: "local",
			parts: ["memory"],
			disk: "quick",
			installPackages: true,
		})
	).id;
	// over before anything asks about a drive
	await t.change("hwcheck.cancel", { box: "local" });
	ids.upload = (
		await t.change("iso.upload.begin", { name: "a.iso", sizeBytes: 10 })
	).uploadId;
	ids.session = (
		await t.change("terminal.sessions.create", { target: "host" })
	).id;
	ids.fact = (
		await t.change("memory.facts.add", {
			project: null,
			kind: "fact",
			text: "a fact",
		})
	).id;
	await t.change("memory.topics.add", { fact: ids.fact, name: "Gardening" });
	ids.topic = (await t.read("memory.topics.list")).topics[0].id;
	await t.change("maintenance.checkAll");
	await t.change("neoUpdate.check");
	ids.volume = (await t.read("docker.volumes.list"))[0].name;
	ids.mac = (await t.read("lan.devices", {}))[0].mac;
	const updates = await t.read("autoUpdate.items");
	ids.updated = updates.items.find(
		(item: { kind: string }) => item.kind === "stack",
	).id;
}

beforeAll(async () => {
	t = await world();
	await seed();
	await seedThings();
}, 90_000);
afterAll(async () => {
	await t.close();
});

/** What the home network gets holds `mark`; what a view only network gets of the same call does not. */
async function kept(path: string, input: unknown, mark: string | undefined) {
	const home = await t.call("lan", path, input);
	expect(home.body, path).toContain(mark);
	const viewed = await t.call("tailscale", path, input);
	expect(viewed.body, path).not.toContain(mark);
	return viewed;
}

/** The data of a query asked from one network. */
async function dataOf(from: Network, path: string, input?: unknown) {
	const res = await t.call(from, path, input);
	expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
	return res.json().result.data;
}

describe("what was not given is never stored", () => {
	/** A change from the home network that is turned down, with what it says. */
	async function refusal(path: string, input: unknown) {
		const res = await t.call("lan", path, input, "mutation");
		expect(res.statusCode, `${path}: ${res.body}`).toBe(400);
		return res.json().error.message as string;
	}

	test("a variable saved back as it was read", async () => {
		const seen = await dataOf("tailscale", "stacks.env.list", stack());
		const plain = seen.vars.find((v: { key: string }) => v.key === "GREETING");
		const { id } = await dataOf("lan", "stacks.get", stack());
		expect(
			await refusal("stacks.env.set", {
				name: "seeded",
				id,
				key: "GREETING",
				kind: "plain",
				value: plain.value,
			}),
		).toBe(
			"Not saved: GREETING was not shown to this page. Reload it and save again.",
		);
		expect(
			await refusal("stacks.env.import", {
				name: "seeded",
				id,
				text: `GREETING=${plain.value}\n`,
				secretsByName: false,
			}),
		).toContain("the imported text");
		expect((await t.call("lan", "stacks.env.list", stack())).body).toContain(
			MARK.plain,
		);
	});

	test("a new stack takes no mark as the value of a variable", async () => {
		const seen = await dataOf("tailscale", "stacks.env.list", stack());
		const plain = seen.vars.find((v: { key: string }) => v.key === "GREETING");
		expect(
			await refusal("stacks.create", {
				opId: randomUUID(),
				name: "copied",
				source: { kind: "inline" },
				compose: "services:\n  web:\n    image: nginx:alpine\n",
				tags: [],
				description: "",
				env: [{ key: "GREETING", kind: "plain", value: plain.value }],
				internal: null,
				publicHostname: null,
				deploy: false,
			}),
		).toBe(
			"Not saved: GREETING was not shown to this page. Reload it and save again.",
		);
		const listed = await t.call("lan", "stacks.get", { name: "copied" });
		expect(listed.statusCode, listed.body).toBe(404);
	});

	test("hooks saved back as they were read", async () => {
		const seen = await dataOf("tailscale", "stacks.get", stack());
		expect(
			await refusal("stacks.settings.update", {
				name: "seeded",
				patch: { hooks: seen.hooks },
			}),
		).toContain("the pre-deploy hook was not shown");
		const kept = await dataOf("lan", "stacks.get", stack());
		expect(kept.hooks.pre).toContain(MARK.hook);
	});

	test("build args saved back as they were read", async () => {
		const seen = await dataOf("tailscale", "imageProjects.get", image());
		expect(
			await refusal("imageProjects.update", {
				name: "built",
				dockerfile: seen.dockerfile,
				buildArgs: seen.buildArgs,
			}),
		).toContain("API_KEY was not shown");
		const kept = await dataOf("lan", "imageProjects.get", image());
		expect(kept.buildArgs).toEqual({ API_KEY: MARK.arg });
	});

	test("commands saved back without the mark, or new ones with it", async () => {
		const seen = await dataOf("tailscale", "backups.items.config", item());
		const { withheld: _mark, ...unmarked } = seen;
		expect(
			await refusal("backups.items.setConfig", {
				id: ids.item,
				config: unmarked,
			}),
		).toContain("the command before the backup was not shown");
		expect(
			await refusal("backups.items.setConfig", {
				id: ids.item,
				config: { ...seen, commands: { after: "true" } },
			}),
		).toContain("the command after the backup was not shown");
		const kept = await dataOf("lan", "backups.items.config", item());
		expect(kept.commands).toEqual({ before: `echo ${MARK.command}` });
	});

	test("a quick start takes no mark from a page", async () => {
		const added = await t.change("terminal.settings.quickStarts.add", {
			id: "q2",
			name: "Shell",
			target: "host",
			withheld: true,
		});
		expect(added.templates.at(-1)).toEqual({
			id: "q2",
			name: "Shell",
			target: "host",
		});
		await t.change("terminal.settings.quickStarts.remove", { id: "q2" });
	});
});

describe("a job says what the pages of its app say", () => {
	const TEXTS = ["overrideText", "riskKeys", "risks", "note"];

	test("a deploy's job has no texts of the stack below full", async () => {
		const home = await dataOf("lan", "jobs.get", { id: ids.job });
		expect(home.result).toHaveProperty("overrideText");
		expect(home.result).toHaveProperty("riskKeys");
		const viewed = await dataOf("tailscale", "jobs.get", { id: ids.job });
		expect(viewed.result.rev).toBe(home.result.rev);
		expect(viewed.target).toBe(home.target);
		const listed = (await dataOf("tailscale", "jobs.list", {})).find(
			(job: { id: string }) => job.id === ids.job,
		);
		const [frames] = await t.watch("tailscale", [
			["jobs.watch", { id: ids.job }],
		]);
		const watched = frames
			?.map((frame) => JSON.parse(frame).result)
			.find((result) => result?.type === "data")?.data;
		for (const job of [viewed, listed, watched])
			for (const key of TEXTS) expect(job.result).not.toHaveProperty(key);
	}, 30_000);

	test("a job of a hidden app says its kind and state, and has no log", async () => {
		const hidden = structuredClone(VIEW);
		hidden.levels.docker.tailscale = "hidden";
		t.policy(hidden);
		try {
			const home = await dataOf("lan", "jobs.get", { id: ids.job });
			const viewed = await dataOf("tailscale", "jobs.get", { id: ids.job });
			expect(viewed).toEqual({
				id: home.id,
				kind: "stack.deploy",
				state: home.state,
				createdAt: home.createdAt,
				updatedAt: home.updatedAt,
				progress: null,
				message: "",
				steps: [],
				target: null,
				result: null,
			});
			const [frames] = await t.watch("tailscale", [
				["jobs.logTail", { id: ids.job, fromLine: 0 }],
			]);
			expect(
				frames?.map((frame) => JSON.parse(frame).error?.message),
			).toContain("Docker is not available from Tailscale.");
		} finally {
			t.policy(VIEW);
		}
	}, 30_000);

	test("the runs that maintenance lists are said the same way", async () => {
		const ref = "busybox:1.36";
		await t.change("docker.images.pull", { ref, opId: randomUUID() });
		const runs = { kind: "image", ref };
		const [home] = await dataOf("lan", "maintenance.runs", runs);
		expect(home.target).toBe(ref);
		const hidden = structuredClone(VIEW);
		hidden.levels.docker.tailscale = "hidden";
		t.policy(hidden);
		try {
			const [viewed] = await dataOf("tailscale", "maintenance.runs", runs);
			expect(viewed).toMatchObject({
				id: home.id,
				kind: "image.pull",
				progress: null,
				message: "",
				steps: [],
				target: null,
				result: null,
			});
		} finally {
			t.policy(VIEW);
		}
	}, 30_000);
});

describe("an app at view: what its pages ask gives no secret", () => {
	test("a refused read says what it takes, a refused change what it needs", async () => {
		const read = await t.call("tailscale", "stacks.compose.get", stack());
		expect(read.json().error.message).toBe(
			"Docker is view only from Tailscale. This takes full access.",
		);
		const change = await t.call(
			"tailscale",
			"stacks.settings.update",
			{ name: "seeded", patch: {} },
			"mutation",
		);
		expect(change.json().error.message).toBe(
			"Docker is view only from Tailscale. Changes need your LAN.",
		);
	});

	test("the Tailscale status carries no login link", async () => {
		const res = await kept("network.tailscale.status", undefined, MARK.login);
		expect(res.statusCode).toBe(200);
		expect(res.json().result.data.backend).toBe("needs-login");
	});

	test("a whole copy is not downloaded", async () => {
		const home = await t.get("lan", "/download/export/vm-1.qcow2");
		expect(home.body).toBe(MARK.export);
		for (const url of [
			"/download/export/vm-1.qcow2",
			"/api/backups/download/any",
			"/api/memory/export/any",
			"/api/docker/volume-file?volume=any&path=any",
		]) {
			const res = await t.get("tailscale", url);
			expect(res.statusCode, url).toBe(403);
			expect(res.json().error, url).toMatch(/is view only from Tailscale\./);
		}
	});

	test("a stack's texts are not given", async () => {
		for (const [path, input, mark] of [
			["stacks.compose.get", { name: "seeded" }, MARK.compose],
			["stacks.revisionCompose", { name: "seeded", rev: 1 }, MARK.compose],
			["stacks.deployedView", { name: "seeded" }, MARK.compose],
			[
				"stacks.filesDiff",
				{ name: "seeded", rev: 2, path: "config/app.env" },
				MARK.file,
			],
		] as const)
			expect((await kept(path, input, mark)).statusCode, path).toBe(403);
	});

	test("variables are masked whatever their name; the names stay", async () => {
		const res = await kept("stacks.env.list", { name: "seeded" }, MARK.plain);
		expect(res.json().result.data.vars).toEqual([
			expect.objectContaining({
				key: "GREETING",
				value: WITHHELD,
				withheld: true,
			}),
			expect.objectContaining({ key: "TOKEN", value: null }),
		]);
		expect(res.body).not.toContain(MARK.secret);
	});

	test("a stack opens without its hooks' text", async () => {
		const res = await kept("stacks.get", { name: "seeded" }, MARK.hook);
		expect(res.json().result.data).toMatchObject({
			name: "seeded",
			withheld: true,
			// that there is a hook is said, not what it runs
			hooks: { pre: WITHHELD, post: "" },
		});
	});

	test("quick starts come by name, without their commands", async () => {
		const res = await kept("terminal.settings.get", undefined, MARK.quick);
		expect(res.json().result.data.templates).toEqual([
			{ id: "q1", name: "Mail", target: "host", withheld: true },
		]);
	});

	test("build args keep their names and lose their values", async () => {
		for (const [path, input] of [
			["imageProjects.get", { name: "built" }],
			["imageProjects.list", undefined],
		] as const) {
			const res = await kept(path, input, MARK.arg);
			expect(res.body, path).toContain("API_KEY");
		}
	});

	test("another server's backup opens without its commands", async () => {
		const res = await kept(
			"backups.items.config",
			{ id: ids.item },
			MARK.command,
		);
		expect(res.json().result.data).toMatchObject({
			project: "authentik",
			commands: { before: WITHHELD },
			withheld: true,
		});
	});

	test("a share that was made is not asked about", async () => {
		const res = await t.call("tailscale", "drop.links.freezeStatus", {
			jobId: "any",
		});
		expect(res.statusCode).toBe(403);
	});

	test("saving a configuration without the commands keeps them", async () => {
		const config = (
			await t.call("tailscale", "backups.items.config", { id: ids.item })
		).json().result.data;
		await t.change("backups.items.setConfig", { id: ids.item, config });
		const saved = await t.read("backups.items.config", { id: ids.item });
		expect(saved.commands).toEqual({ before: `echo ${MARK.command}` });
	});
});

/** Ids of the right shape that name nothing: a read about them looks at nothing seeded. */
const NONE = {
	id: "aaaaaaaaaaaa",
	hex16: "a".repeat(16),
	hex32: "a".repeat(32),
	uuid: "00000000-0000-4000-8000-000000000000",
	box: "local",
	mac: "02:00:00:00:00:01",
};
const stack = () => ({ name: "seeded" });
const image = () => ({ name: "built" });
const machine = () => ({ name: ids.machine });
const item = () => ({ id: ids.item });
const server = () => ({ ref: { id: ids.server } });
const sshServer = () => ({ id: ids.sshServer });
const none = () => ({ id: NONE.id });
const word = () => ({ id: "any" });
const note = () => ({ noteId: NONE.id });
const project = () => ({ project: "any" });
const root = () => ({ root: "/" });
const span = () => ({ from: T0 - 3_600_000, to: T0 });

/** The input of each read that takes one. */
const STACK_DIR = "/stacks/seeded";
const folder = () => ({ path: STACK_DIR });
const open = () => ({ id: ids.session });
/** A chat view of the open session. */
const claude = () => ({ id: ids.session, sessionId: NONE.uuid });
const INPUT: Record<string, () => unknown> = {
	"activity.history": () => ({ kind: "host", key: "host", range: "1h" }),
	"activity.series": () => ({ kind: "stack", range: "1h" }),
	"activity.diskUse": () => ({ box: NONE.box, range: "7" }),
	"activity.events": () => ({}),
	"activity.hardware.series": () => ({ names: ["cpu"], range: "1h" }),
	"apiTokens.calls": () => ({ id: ids.token }),
	"assistant.chats.get": () => ({ id: ids.chat }),
	"assistant.chats.export": () => ({ id: ids.chat }),
	"autoUpdate.runs": () => ({ limit: 5 }),
	"autoUpdate.run": () => ({ runId: NONE.uuid }),
	"autoUpdate.mounts": () => ({ itemId: ids.updated }),
	"autoUpdate.vmSudo": () => ({ itemId: NONE.uuid }),
	"backups.icloud.folders": () => ({ share: null, folder: "" }),
	"backups.icloud.immichTargets": () => ({
		destination: { share: null, folder: "photos" },
	}),
	"backups.icloud.move.preview": () => ({
		part: "drive",
		drive: { place: "home", share: null, folder: "drive" },
	}),
	"backups.takeout.folders": () => ({ share: null, folder: "" }),
	"backups.takeout.move.preview": () => ({
		archive: { place: "home", share: null, folder: "takeout" },
	}),
	"backups.takeout.report.rows": () => ({ category: "both" }),
	"backups.takeout.repair.rows": () => ({ planId: "a".repeat(20) }),
	"backups.takeout.duplicates.groups": () => ({ scope: "takeout" }),
	"backups.docker.stack.get": stack,
	"backups.docker.runs": () => ({ limit: 5 }),
	"backups.docker.restorePoints": () => ({ stack: "seeded" }),
	"backups.items.get": item,
	"backups.items.runs": () => ({}),
	"backups.items.points": item,
	"backups.items.config": item,
	"backups.items.restoreChain": () => ({ chain: "any" }),
	"backups.items.browse": () => ({ id: ids.item, pointId: "any", path: "/" }),
	"backups.items.changes": () => ({ id: ids.item, pointId: "any" }),
	"backups.servers.get": () => ({ id: ids.server }),
	"backups.servers.stats": () => ({ id: ids.server }),
	"backups.servers.browse": () => ({ ...server(), path: "/" }),
	"backups.servers.projects": server,
	"backups.servers.containers": server,
	"backups.list": () => ({}),
	"backups.get": none,
	"backups.schedule.get": machine,
	"backups.oldDisks": () => ({}),
	"boxes.addState": () => ({ id: NONE.box }),
	"catalog.get": () => ({ key: "casaos.any" }),
	"catalog.readme": () => ({ key: "casaos.any" }),
	"cloudflare.logs": () => ({ lines: 10 }),
	"connectivity.history": () => ({ id: "default-gateway", range: "1h" }),
	"connectivity.outages": () => ({}),
	"disk.health.values": () => ({ box: NONE.box, key: ids.drive }),
	"disk.latest": root,
	"disk.history": root,
	"disk.node": () => ({ scanId: Number(ids.scan), path: "/" }),
	"disk.compare": () => ({
		root: "/",
		fromScanId: Number(ids.scan),
		toScanId: Number(ids.scan),
		path: "/",
	}),
	"disk.owners": () => ({ paths: ["/"] }),
	"disk.systemMove.plan": () => ({
		driveId: "any",
		serial: "any",
		tableId: "any",
	}),
	"drop.items.list": () => ({}),
	"drop.items.handouts": () => ({ id: "any" }),
	"drop.arrived": () => ({ itemId: "any" }),
	"docker.containers.list": () => ({ all: true }),
	"docker.volumes.files.list": () => ({ volume: ids.volume, path: "/" }),
	"files.machine": machine,
	"files.placeInfo": () => ({ paths: [STACK_DIR] }),
	"files.list": folder,
	"files.stat": folder,
	"files.info": folder,
	"files.count": folder,
	"files.read": () => ({ path: `${STACK_DIR}/compose.yaml` }),
	"files.tree": folder,
	"files.grep": () => ({ path: STACK_DIR, pattern: "PASSWORD" }),
	"home.noteText": () => ({ id: ids.page }),
	"hwcheck.prepare": () => ({
		box: NONE.box,
		parts: ["memory"],
		disk: "quick",
	}),
	"hwcheck.status": () => ({ box: NONE.box }),
	"hwcheck.get": () => ({ id: ids.check }),
	"hwcheck.compare": () => ({ a: ids.check, b: ids.check }),
	"hwcheck.smartRead": () => ({ box: NONE.box }),
	"imageProjects.get": image,
	"imageProjects.exists": image,
	"imageProjects.builds": image,
	"imageProjects.filesStatus": image,
	"iso.fromDiskPlan": () => ({ machine: machine().name }),
	"iso.upload.status": () => ({ uploadId: ids.upload }),
	"iso.nas.browse": () => ({ name: "media", rel: "" }),
	"jobs.list": () => ({}),
	"jobs.get": () => ({ id: ids.job }),
	"lan.device": () => ({ mac: ids.mac }),
	"lan.presence": () => ({ mac: ids.mac }),
	"lan.wakeState": () => ({ mac: ids.mac }),
	"machines.get": machine,
	"machines.moveCheck": () => ({ name: ids.machine, to: "box-aaaaaaaa" }),
	"machines.moveSettlePlan": () => ({ uuid: NONE.uuid }),
	"machines.originalOnlyOnCopy": () => ({ uuid: NONE.uuid }),
	"machines.snapshots.list": machine,
	"machines.terminal.status": machine,
	"machines.webAddress.get": machine,
	"machines.hostnames.list": machine,
	"machines.stats": () => ({ name: ids.machine, range: "1h" }),
	"machines.logs": () => ({ name: ids.machine, source: "events", lines: 10 }),
	"maintenance.changelogs.get": word,
	"maintenance.changelogs.estimate": () => ({ groups: "pending" }),
	"maintenance.vulns.list": () => ({}),
	"maintenance.vulns.detail": () => ({
		cve: "CVE-2000-0000",
		kind: "host",
		ref: "host",
	}),
	"maintenance.runs": () => ({ kind: "host", ref: "host" }),
	"media.supported": () => ({ stack: "jellyfin" }),
	"media.list": () => ({ stack: "jellyfin" }),
	"media.estimate": () => ({ stack: "jellyfin", ids: ["any"] }),
	"media.movePreview": () => ({ stack: "jellyfin", ids: ["any"] }),
	"memory.runningNotes.usage": () => ({ from: "2027-01-01", to: "2027-01-02" }),
	"memory.runningNotes.conversation": () => ({ session: "any" }),
	"memory.projects.get": project,
	"memory.projects.sessions": project,
	"memory.computers.preview": () => ({ type: "same", device: "a", as: "b" }),
	"memory.agentFiles.read": () => ({ name: "any" }),
	"memory.agentFiles.versions": () => ({ name: "any" }),
	"memory.agentFiles.readVersion": () => ({ name: "any", id: NONE.uuid }),
	"memory.timeline.range": span,
	"memory.timeline.place": () => ({ session: "any", at: T0 }),
	"memory.usage.limits": () => ({}),
	"memory.usage.spend": () => ({ period: "week", by: "project" }),
	"memory.usage.days": () => ({ ...span(), by: "project" }),
	"memory.storage.keepSize": () => ({ keepMonths: 3 }),
	"memory.storage.deleteSize": () => ({ by: "project", project: "any" }),
	"memory.facts.list": () => ({}),
	"memory.facts.get": () => ({ id: ids.fact }),
	"memory.facts.told": project,
	"memory.draw.estimate": project,
	"memory.draw.project": project,
	"memory.pages.list": () => ({}),
	"memory.pages.get": () => ({ page: "any" }),
	"memory.pages.history": () => ({ page: "any" }),
	"memory.map": () => ({ kinds: [], old: false }),
	"memory.topics.get": () => ({ id: ids.topic }),
	"memory.topics.ofFact": () => ({ id: ids.fact }),
	"memory.topics.ofProject": project,
	"memory.conversations.get": () => ({ session: "any" }),
	"memory.search": () => ({ q: "password" }),
	"metrics.history": () => ({ range: "1h" }),
	"neoUpdate.log": () => ({ id: NONE.hex16 }),
	"neoUpdate.upload.status": () => ({ uploadId: NONE.hex32 }),
	"netflows.query": () => ({}),
	"netflows.owners": () => ({ range: "1h" }),
	"netflows.series": () => ({
		owner: "stack:seeded",
		direction: "out",
		peerIp: "192.168.1.2",
		port: 443,
		proto: "tcp",
		scope: "lan",
		range: "1h",
	}),
	"network.dns.routerGuide": () => ({ kind: "generic" }),
	"network.gateway.route.get": none,
	"network.gateway.assistant.question": () => ({ route: NONE.id }),
	"network.gateway.assistant.log": word,
	"notes.versions.list": () => ({ noteId: ids.page }),
	"notes.versions.get": none,
	"notes.versions.count": note,
	"notes.db.history.entry": () => ({
		id: ids.database,
		entryId: NONE.id,
		rev: 0,
	}),
	"notes.db.history.deleted": () => ({ id: ids.database }),
	"notes.db.history.versions": () => ({ id: ids.database }),
	"notes.db.history.versionContent": () => ({
		id: ids.database,
		versionId: NONE.id,
	}),
	"notes.db.get": () => ({ id: ids.database }),
	"notes.db.entries": () => ({ id: ids.database, timeZone: "UTC" }),
	"notes.db.todos": () => ({}),
	"notes.db.range": () => ({
		id: ids.database,
		column: ids.column,
		from: "2027-01-01",
		to: "2027-01-02",
	}),
	"notes.db.entry": () => ({ id: ids.database, entryId: NONE.id }),
	"notes.db.entryByPage": () => ({ pageId: NONE.id }),
	"notes.db.planType": () => ({
		id: ids.database,
		columnId: ids.column,
		to: { type: "text" },
	}),
	"notes.things.search": () => ({ query: "seeded" }),
	"notes.things.status": () => ({ refs: [{ kind: "stack", id: "seeded" }] }),
	"notes.mentions.naming": () => ({ kind: "stack", ref: "seeded" }),
	"notes.writable": () => ({ id: ids.page }),
	"notes.search": () => ({ query: "password" }),
	"processes.timeline": () => ({ ...span(), step: 1 }),
	"processes.top": span,
	"speedtest.history": () => ({ range: "24h" }),
	"speedtest.get": () => ({ id: ids.speedtest }),
	"sshKeys.publicKey": () => ({ name: "one" }),
	"sshServers.get": sshServer,
	"sshServers.publicKey": sshServer,
	"sshServers.claude": sshServer,
	"sshServers.vscode": sshServer,
	"stacks.sleep.get": stack,
	"stacks.get": stack,
	"stacks.data.get": stack,
	"stacks.filesStatus": stack,
	"stacks.directoryFolder": stack,
	"stacks.filesRestorePlan": () => ({ name: "seeded", rev: 1 }),
	"stacks.revisions": () => ({ name: "seeded", limit: 10 }),
	"stacks.deployments.list": stack,
	"stacks.env.list": stack,
	"stacks.storage.list": stack,
	"stacks.publishing.get": stack,
	"stacks.paths.browse": () => ({ dir: "/srv" }),
	"statelock.attempts": () => ({}),
	"storage.mounts.browse": () => ({ name: "media", rel: "" }),
	"terminal.sessions.gone": () => ({ id: "aaaaaaaaaa" }),
	"updates.apt.run": word,
	"ops.power.impact": () => ({ box: "local", action: "reboot" }),
	"ops.services.list": () => ({ box: "local" }),
	"ops.journal.boots": () => ({ box: "local" }),
	"ops.journal.read": () => ({
		box: "local",
		read: { source: "all", priority: 7, limit: 10 },
	}),
	"ops.audit.list": () => ({ filter: {} }),
	"ops.audit.count": () => ({ filter: {} }),
	"ops.services.restartResult": () => ({
		id: "11111111-1111-4111-8111-111111111111",
	}),
	// the full reads: an input of the right shape, refused before it is looked at
	"stacks.compose.get": stack,
	"stacks.revisionCompose": () => ({ name: "seeded", rev: 1 }),
	"stacks.deployedView": stack,
	"stacks.filesDiff": () => ({
		name: "seeded",
		rev: 2,
		path: "config/app.env",
	}),
	// subscriptions
	"drop.rooms.watch": word,
	"docker.logs.stream": () => ({ tail: 50 }),
	"jobs.watch": () => ({ id: ids.job }),
	"jobs.logTail": () => ({ id: ids.job, fromLine: 0 }),
	"machines.statsLive": machine,
	"notes.db.watch": () => ({ id: ids.database, rev: 0 }),
	"processes.live": () => ({ sort: "cpu" }),
	"processes.overview": () => ({ view: "processes" }),
	"terminal.history": () => ({ id: ids.session, lines: 10 }),
	"terminal.clipboard.list": open,
	"terminal.claude.probe": open,
	"terminal.claude.watch": open,
	"terminal.claude.commands": open,
	"terminal.claude.peek": open,
	"terminal.claude.approvals.watch": open,
	"terminal.claude.history": () => ({ ...claude(), cursor: "abc" }),
	"terminal.claude.full": () => ({
		...claude(),
		src: 0,
		itemId: "a",
		field: "text",
	}),
	"terminal.claude.image": () => ({
		...claude(),
		src: 0,
		itemId: "a",
		index: 0,
		part: 0,
	}),
	"terminal.claude.lane": () => ({ ...claude(), agentId: "a".repeat(17) }),
	"terminal.claude.plugin.status": () => ({ target: "host" }),
	"vscode.status": () => ({ sessionId: ids.session }),
	"vscode.folder": () => ({ sessionId: ids.session }),
	"drop.links.freezeStatus": () => ({ jobId: ids.job }),
};

type Procedure = { _def: { type: "query" | "mutation" | "subscription" } };
const procedures = (
	appRouter as unknown as { _def: { procedures: Record<string, Procedure> } }
)._def.procedures;

/** Every procedure that reads: the queries, the subscriptions and the reads sent as mutations. */
const reads = Object.entries(procedures)
	.filter(
		([path, p]) =>
			p._def.type !== "mutation" ||
			kindOfProcedure(path, "mutation") === "view",
	)
	.map(([path, p]) => ({ path, type: p._def.type }));

describe("every read of the real router, with every app at view", () => {
	test("is in one of the two lists, and in only one", () => {
		const names = [
			...reads.map((r) => r.path),
			// the plugin's archive is named after its version
			...t.routes.map((url) => `GET ${url.replace(/neo-[\d.]+\.zip$/, "*")}`),
		];
		const listed = (name: string) =>
			Number(Object.hasOwn(BEYOND_LOOKING, name)) + Number(LOOKING.has(name));
		expect([...new Set(names)].filter((name) => listed(name) !== 1)).toEqual(
			[],
		);
		expect(
			[...Object.keys(BEYOND_LOOKING), ...LOOKING].filter(
				(name) => !names.includes(name),
			),
		).toEqual([]);
	});

	/** What one answer was: something that was looked through, a refusal by the level of an app, or neither. */
	type Answer = "data" | "refused" | "unchecked";
	const byLevel = (message: unknown) =>
		typeof message === "string" && parseRefusal(message) !== undefined;

	/**
	 * Calls every read and GET route from `from`: which of them gave which marked value, and which answered neither data
	 * nor a refusal by level, so that nothing is known about what they would give.
	 */
	async function ask(from: Network) {
		const marks = Object.entries(MARK);
		const given: Array<{ read: string; mark: string }> = [];
		const unchecked: string[] = [];
		const look = (read: string, answer: Answer, text: string) => {
			if (answer === "unchecked") unchecked.push(read);
			for (const [mark, value] of marks)
				if (text.includes(value)) given.push({ read, mark });
		};
		for (const { path, type } of reads) {
			if (type === "subscription") continue;
			const res = await t.call(
				from,
				path,
				INPUT[path]?.(),
				type === "mutation" ? "mutation" : "query",
			);
			const answer: Answer =
				res.statusCode === 200
					? "data"
					: res.statusCode === 403 && byLevel(res.json().error.message)
						? "refused"
						: "unchecked";
			look(path, answer, res.body);
		}
		const subscriptions = reads
			.filter((r) => r.type === "subscription")
			.map((r) => [r.path, INPUT[r.path]?.()] as const);
		const said = await t.watch(from, subscriptions);
		for (const [i, [path]] of subscriptions.entries()) {
			const frames = (said[i] ?? []).map(
				(frame) =>
					JSON.parse(frame) as {
						result?: { type?: string };
						error?: { message?: string };
					},
			);
			const answer: Answer = frames.some((f) => f.result?.type === "data")
				? "data"
				: frames.some((f) => byLevel(f.error?.message))
					? "refused"
					: "unchecked";
			look(path, answer, (said[i] ?? []).join(""));
		}
		for (const route of new Set(t.routes)) {
			const url = URL_OF[route]?.() ?? route.replace(/:[A-Za-z]+|\*/g, "any");
			const res = await t.get(from, url);
			const answer: Answer =
				res.statusCode === 200
					? "data"
					: res.statusCode === 403 && byLevel(res.json().error)
						? "refused"
						: "unchecked";
			// the plugin's archive is named after its version
			look(`GET ${route.replace(/neo-[\d.]+\.zip$/, "*")}`, answer, res.body);
		}
		return { given, unchecked };
	}

	let home: Awaited<ReturnType<typeof ask>>;
	let away: Awaited<ReturnType<typeof ask>>;
	beforeAll(async () => {
		home = await ask("lan");
		away = await ask("tailscale");
	}, 90_000);

	/** Content of a file, given by the level of Files alone. */
	const fileContent = (g: { read: string }) => BY_OWN_LEVEL.has(g.read);

	test("looks at every read from the home network, or names it with the reason", () => {
		expect([...home.unchecked].sort()).toEqual(Object.keys(NOT_CHECKED).sort());
	});

	test("and from a network that may only look, data or a refusal by level", () => {
		expect(
			away.unchecked.filter((name) => !Object.hasOwn(NOT_CHECKED, name)),
		).toEqual([]);
	});

	test("answers none of the marked values, apart from content of files", () => {
		expect(away.given.filter((g) => !fileContent(g))).toEqual([]);
		// Files goes by its own level: with Files at view it reads what stands in the folder of a stack
		expect(away.given).toEqual(
			expect.arrayContaining([
				{ read: "files.read", mark: "compose" },
				{ read: "GET /api/files/download", mark: "compose" },
			]),
		);
	});

	test("and from the home network the same calls give them only where the list says so", () => {
		// the calls look where the values are
		expect([...new Set(home.given.map((g) => g.mark))].sort()).toEqual([
			"arg",
			"command",
			"compose",
			"digest",
			"export",
			"file",
			"hook",
			"login",
			"plain",
			"quick",
		]);
		expect(
			home.given.filter(
				(g) => !fileContent(g) && !Object.hasOwn(BEYOND_LOOKING, g.read),
			),
		).toEqual([]);
	});
});

/**
 * Reads and routes that answer neither data nor a refusal by level here, by the reason: what they would answer is not
 * looked at. A read that is not named and answers neither fails the tests, and so does one named that answers.
 */
const NOT_CHECKED_BECAUSE: Record<string, readonly string[]> = {
	"open to everybody, or with a credential of its own": [
		"GET /app-login/confirm",
		"GET /desktop/wallpaper/:hash",
		"GET /mcp",
		"GET /memory/cli/:name",
		"GET /memory/connect/*",
		"GET /memory/plugin/*",
		"GET /memory/plugin/marketplace.json",
		"GET /oidc/*",
		"GET /trpc",
		"GET /trpc/:path",
	],
	"a socket: nothing to answer without an upgrade, the level is judged before":
		[
			"GET /ws/console/:name",
			"GET /ws/notes/:id",
			"GET /ws/terminal/:sessionId",
		],
	"takes a ticket that a call with full access makes": [
		"GET /api/backups/download/:token",
		"GET /api/docker/volume-file",
		"GET /api/files/archive",
		"GET /api/memory/export/:ticket",
	],
	"a picture by an id nothing here has": [
		"GET /api/catalog/icon/:key",
		"GET /api/catalog/readme-image/:key/:id",
		"GET /api/desktop/icon/:routeId",
		"GET /api/docker/stack-icon/:stackId/:kind",
	],
	"no upload, attachment or file of that kind was made": [
		"GET /api/assistant/attachments/:id",
		"GET /api/assistant/shots/:file",
		"GET /api/drop/item/:id/content",
		"GET /api/drop/item/:id/zip",
		"GET /api/drop/received/zip",
		"GET /api/drop/upload/:id/status",
		"GET /api/notes/files/:fileId",
	],
	"the mock host has no log of that container": ["GET /api/docker/logs/:file"],
	"the catalog is fetched from outside": ["catalog.get", "catalog.readme"],
	"needs a finished backup": [
		"backups.get",
		"backups.items.browse",
		"backups.items.changes",
		"backups.items.restoreChain",
	],
	"needs a connected account or an export to import": [
		"GET /api/backups/takeout/report.csv",
		"backups.icloud.move.preview",
		"backups.takeout.move.preview",
	],
	"needs a settings file to start with": ["settings.env.get"],
	"needs a second server": [
		"boxes.addState",
		"machines.moveCheck",
		"machines.moveSettlePlan",
	],
	"needs a move of the system disk": ["disk.systemMove.plan"],
	"needs a report of the maintenance scanner": [
		"maintenance.changelogs.get",
		"maintenance.vulns.detail",
	],
	"needs films of a Jellyfin library": ["media.estimate", "media.movePreview"],
	"needs what a linked computer sends to Memory": [
		"memory.agentFiles.read",
		"memory.agentFiles.readVersion",
		"memory.computers.preview",
		"memory.conversations.get",
		"memory.projects.get",
		"memory.projects.sessions",
		"memory.topics.ofProject",
	],
	"needs a run of an update": [
		"autoUpdate.run",
		"neoUpdate.log",
		"neoUpdate.upload.status",
		"updates.apt.run",
		"ops.services.restartResult",
	],
	"needs a virtual machine that is updated": ["autoUpdate.vmSudo"],
	"needs a published name": [
		"drop.rooms.watch",
		"network.gateway.assistant.log",
		"network.gateway.assistant.question",
		"network.gateway.route.get",
	],
	"needs a share that is being made": ["drop.links.freezeStatus"],
	"needs text typed into a note or a database": [
		"notes.db.entry",
		"notes.db.history.entry",
		"notes.db.history.versionContent",
		"notes.versions.get",
	],
	"the saved server signs in with a password": ["sshServers.publicKey"],
	"the seeded stack is not a folder stack": [
		"stacks.directoryFolder",
		"stacks.paths.browse",
	],
	"needs a Claude Code conversation in the terminal": [
		"terminal.claude.full",
		"terminal.claude.history",
		"terminal.claude.image",
		"terminal.claude.lane",
		"terminal.claude.peek",
	],
	"says nothing until something happens": [
		"drop.watch",
		"notes.db.watch",
		"terminal.events",
	],
};
const NOT_CHECKED: Record<string, string> = Object.fromEntries(
	Object.entries(NOT_CHECKED_BECAUSE).flatMap(([why, names]) =>
		names.map((name) => [name, why]),
	),
);

/** Where a route needs more than a filler to be asked about something that exists. */
const URL_OF: Record<string, () => string> = {
	"/download/export/:file": () => "/download/export/vm-1.qcow2",
	"/api/files/download": () =>
		`/api/files/download?path=${STACK_DIR}/compose.yaml`,
	"/api/files/preview": () => "/api/files/preview?path=/home/user/picture.png",
	"/api/docker/logs/:file": () => "/api/docker/logs/jellyfin.log",
	"/api/machines/:name/screenshot.png": () =>
		`/api/machines/${ids.machine}/screenshot.png`,
};
