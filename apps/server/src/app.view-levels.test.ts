import { randomBytes, randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { FeatureId, type Network } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { sessionOn } from "../test/signin.js";
import { appOfRoute, kindOfProcedure } from "./access/map.js";
import { type Policy, PRESET, writePolicy } from "./access/policy.js";
import { BEYOND_LOOKING, LOOKING } from "./access/reads.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { appRouter } from "./routers/index.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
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
	const app = await createApp({
		db,
		auth,
		dataKey: key,
		host,
		clock: () => T0,
		terminal: { peerAddress: (_request: IncomingMessage) => peer },
		exports: { dir: exports, stagingDir: staging },
		stacks,
		memory: { dir: join(home, "memory") },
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
			headers: { cookie: at.cookie },
		});
	};
	/** What each subscription says first (nothing within the wait: an empty text). */
	const watch = async (
		from: Network,
		wanted: ReadonlyArray<readonly [string, unknown]>,
	): Promise<string[]> => {
		if (app.server.address() === null)
			await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as AddressInfo;
		const at = come(from);
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: { origin: ORIGIN, cookie: at.cookie },
		});
		const said = wanted.map(() => "");
		await new Promise<void>((resolve, reject) => {
			ws.once("error", reject);
			ws.on("message", (raw) => {
				const text = raw.toString();
				if (!text.startsWith("{")) return;
				const frame = JSON.parse(text) as { id?: number };
				if (frame.id !== undefined) said[frame.id - 1] += text;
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
		routes,
		call,
		change,
		read,
		get,
		watch,
		close: async () => {
			await app.close();
			db.$client.close();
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
			hooks: { pre: `curl -H ${MARK.hook} example.com`, post: "" },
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

beforeAll(async () => {
	t = await world();
	await seed();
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

describe("an app at view: what its pages ask gives no secret", () => {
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
				value: null,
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
			hooks: { pre: "", post: "" },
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
			commands: {},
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
const sshServer = () => ({ id: "srv-aaaaaaaa" });
const none = () => ({ id: NONE.id });
const word = () => ({ id: "any" });
const note = () => ({ noteId: NONE.id });
const project = () => ({ project: "any" });
const path = () => ({ path: "/etc" });
const root = () => ({ root: "/" });
const span = () => ({ from: T0 - 3_600_000, to: T0 });

/** The input of each read that takes one. */
const INPUT: Record<string, () => unknown> = {
	"activity.history": () => ({ kind: "host", key: "host", range: "1h" }),
	"activity.series": () => ({ kind: "stack", range: "1h" }),
	"activity.diskUse": () => ({ box: NONE.box, range: "7" }),
	"activity.events": () => ({}),
	"activity.hardware.series": () => ({ names: ["cpu"], range: "1h" }),
	"apiTokens.calls": word,
	"assistant.chats.get": word,
	"assistant.chats.export": word,
	"autoUpdate.runs": () => ({ limit: 5 }),
	"autoUpdate.run": () => ({ runId: NONE.uuid }),
	"autoUpdate.mounts": () => ({ itemId: NONE.uuid }),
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
	"connectivity.history": () => ({ id: "any", range: "1h" }),
	"connectivity.outages": () => ({}),
	"disk.health.values": () => ({ box: NONE.box, key: NONE.hex16 }),
	"disk.latest": root,
	"disk.history": root,
	"disk.node": () => ({ scanId: 1, path: "/" }),
	"disk.compare": () => ({ root: "/", fromScanId: 1, toScanId: 2, path: "/" }),
	"disk.owners": () => ({ paths: ["/"] }),
	"disk.systemMove.plan": () => ({
		driveId: "any",
		serial: "any",
		tableId: "any",
	}),
	"drop.items.list": () => ({}),
	"docker.containers.list": () => ({ all: true }),
	"docker.volumes.files.list": () => ({ volume: "any", path: "/" }),
	"files.machine": machine,
	"files.placeInfo": () => ({ paths: ["/etc"] }),
	"files.list": path,
	"files.stat": path,
	"files.info": path,
	"files.count": path,
	"files.read": () => ({ path: "/etc/hostname" }),
	"files.tree": path,
	"files.grep": () => ({ path: "/etc", pattern: "PASSWORD" }),
	"home.noteText": none,
	"hwcheck.prepare": () => ({
		box: NONE.box,
		parts: ["memory"],
		disk: "quick",
	}),
	"hwcheck.status": () => ({ box: NONE.box }),
	"hwcheck.get": () => ({ id: NONE.hex16 }),
	"hwcheck.compare": () => ({ a: NONE.hex16, b: NONE.hex16 }),
	"hwcheck.smartRead": () => ({ box: NONE.box }),
	"imageProjects.get": image,
	"imageProjects.exists": image,
	"imageProjects.builds": image,
	"imageProjects.filesStatus": image,
	"iso.upload.status": () => ({ uploadId: NONE.hex32 }),
	"iso.nas.browse": () => ({ name: "any", rel: "" }),
	"jobs.list": () => ({}),
	"jobs.get": () => ({ id: ids.job }),
	"lan.device": () => ({ mac: NONE.mac }),
	"lan.presence": () => ({ mac: NONE.mac }),
	"lan.wakeState": () => ({ mac: NONE.mac }),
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
	"media.supported": () => ({ stack: "seeded" }),
	"media.list": () => ({ stack: "seeded" }),
	"media.estimate": () => ({ stack: "seeded", ids: ["any"] }),
	"media.movePreview": () => ({ stack: "seeded", ids: ["any"] }),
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
	"memory.facts.get": word,
	"memory.facts.told": project,
	"memory.draw.estimate": project,
	"memory.draw.project": project,
	"memory.pages.list": () => ({}),
	"memory.pages.get": () => ({ page: "any" }),
	"memory.pages.history": () => ({ page: "any" }),
	"memory.map": () => ({ kinds: [], old: false }),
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
	"notes.versions.list": note,
	"notes.versions.get": none,
	"notes.versions.count": note,
	"notes.db.history.entry": () => ({ id: NONE.id, entryId: NONE.id }),
	"notes.db.history.deleted": none,
	"notes.db.history.versions": none,
	"notes.db.history.versionContent": () => ({
		id: NONE.id,
		versionId: NONE.id,
	}),
	"notes.db.get": none,
	"notes.db.entries": () => ({ id: NONE.id, timeZone: "UTC" }),
	"notes.db.todos": () => ({}),
	"notes.db.range": () => ({
		id: NONE.id,
		column: NONE.id,
		from: "2027-01-01",
		to: "2027-01-02",
	}),
	"notes.db.entry": () => ({ id: NONE.id, entryId: NONE.id }),
	"notes.db.entryByPage": () => ({ pageId: NONE.id }),
	"notes.db.planType": () => ({
		id: NONE.id,
		columnId: NONE.id,
		to: { type: "text" },
	}),
	"notes.things.search": () => ({ query: "seeded" }),
	"notes.things.status": () => ({ refs: [{ kind: "stack", id: "seeded" }] }),
	"notes.mentions.naming": () => ({ kind: "stack", ref: "seeded" }),
	"notes.writable": none,
	"notes.search": () => ({ query: "password" }),
	"processes.timeline": () => ({ ...span(), step: 1 }),
	"processes.top": span,
	"speedtest.history": () => ({ range: "24h" }),
	"speedtest.get": word,
	"sshKeys.publicKey": () => ({ name: "any" }),
	"sshServers.get": sshServer,
	"sshServers.publicKey": sshServer,
	"sshServers.claude": sshServer,
	"sshServers.vscode": sshServer,
	"stacks.sleep.get": stack,
	"stacks.get": stack,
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
	"storage.mounts.browse": () => ({ name: "any", rel: "" }),
	"terminal.sessions.gone": () => ({ id: "aaaaaaaaaa" }),
	"updates.apt.run": word,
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
	"notes.db.watch": () => ({ id: NONE.id, rev: 0 }),
	"processes.live": () => ({ sort: "cpu" }),
	"processes.overview": () => ({ view: "processes" }),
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

	/** Calls every read from `from` and says which of them gave which marked value. */
	async function askAll(from: Network) {
		const marks = Object.entries(MARK);
		const given: Array<{ read: string; mark: string }> = [];
		const refused: string[] = [];
		const look = (read: string, text: string) => {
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
			// an input the schema refuses would look at nothing (its message is the list of issues)
			if (res.statusCode === 400 && res.json().error.message.startsWith("["))
				refused.push(`${path}: ${res.body}`);
			look(path, res.body);
		}
		const subscriptions = reads
			.filter((r) => r.type === "subscription")
			.map((r) => [r.path, INPUT[r.path]?.()] as const);
		const said = await t.watch(from, subscriptions);
		for (const [i, [path]] of subscriptions.entries()) {
			const text = said[i] ?? "";
			if (text.includes('"message":"[')) refused.push(`${path}: ${text}`);
			look(path, text);
		}
		return { given, refused };
	}

	test("answers none of the marked values", async () => {
		const { given, refused } = await askAll("tailscale");
		expect(refused).toEqual([]);
		expect(given).toEqual([]);
	}, 60_000);

	test("and from the home network the same calls give them only where the list says so", async () => {
		const { given } = await askAll("lan");
		// the calls look where the values are
		expect([...new Set(given.map((g) => g.mark))].sort()).toEqual([
			"arg",
			"command",
			"compose",
			"file",
			"hook",
			"login",
			"plain",
			"quick",
		]);
		expect(given.filter((g) => !Object.hasOwn(BEYOND_LOOKING, g.read))).toEqual(
			[],
		);
	}, 60_000);

	test("no GET route answers one of the marked values", async () => {
		const failed: string[] = [];
		for (const route of new Set(t.routes)) {
			const url = URL_OF[route] ?? route.replace(/:[A-Za-z]+|\*/g, "any");
			const res = await t.get("tailscale", url);
			for (const [which, mark] of Object.entries(MARK))
				if (res.body.includes(mark)) failed.push(`${route} gives ${which}`);
		}
		expect(failed).toEqual([]);
	}, 60_000);
});

/** Where a route needs more than a filler to be asked about something that exists. */
const URL_OF: Record<string, string> = {
	"/download/export/:file": "/download/export/vm-1.qcow2",
};
