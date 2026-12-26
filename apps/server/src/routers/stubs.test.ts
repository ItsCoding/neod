import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "./index.js";

const policyDb = openDb(":memory:");
runMigrations(policyDb);

const ID = "abcde12345";
const DEVICE = "6f1c1d3e-8f0b-4f6e-9c1a-2b7d6a4e5f10";
const OP = "3f2b8c1e-6d3a-4c58-9a57-0d6b1d1c8e11";
const UPLOAD = "0123456789abcdef0123456789abcdef";
const JOB = "abcdef012345";

// The phase 1 contract: every procedure the lanes fill in, with a valid input.
const CONTRACT: Record<string, unknown> = {
	"terminal.targets.list": undefined,
	"terminal.sessions.list": undefined,
	"terminal.sessions.watch": undefined,
	"terminal.sessions.create": { target: "host" },
	"terminal.sessions.rename": { id: ID, name: "new" },
	"terminal.sessions.kill": { id: ID },
	"terminal.sessions.detach": { id: ID, deviceId: DEVICE },
	"terminal.sessions.push": { id: ID, toDeviceId: DEVICE },
	"terminal.sessions.gone": { id: ID },
	"terminal.events": undefined,
	"terminal.history": { id: ID, lines: 100 },
	"terminal.clipboard.list": { id: ID },
	"terminal.clipboard.clear": { id: ID },
	"terminal.settings.get": undefined,
	"terminal.settings.set": { fontSize: 14 },
	"terminal.settings.quickStarts.add": {
		id: "q1",
		name: "Logs",
		target: "host",
	},
	"terminal.settings.quickStarts.rename": { id: "q1", name: "Logs" },
	"terminal.settings.quickStarts.remove": { id: "q1" },
	"sshKeys.list": undefined,
	"sshKeys.generate": { name: "laptop" },
	"sshKeys.import": { name: "laptop", privateKey: "k" },
	"sshKeys.delete": { name: "laptop" },
	"sshKeys.setDefault": { name: "laptop" },
	"sshKeys.publicKey": { name: "laptop" },
	"knownHosts.list": undefined,
	"knownHosts.remove": { host: "localhost", port: 22 },
	"totp.status": undefined,
	"totp.begin": undefined,
	"totp.confirm": { code: "123456" },
	"totp.disable": { password: "pw", code: "123456" },
	"auth.loginTotp": { challenge: "c", code: "123456" },
	// Phase 2 (2a.7): the VM, image and job contract.
	"machines.list": undefined,
	"machines.watch": undefined,
	"machines.get": { name: "dev-box" },
	"machines.capacity": undefined,
	"machines.power": { name: "dev-box", action: "start", opId: OP },
	"machines.create": {
		opId: OP,
		name: "dev-box",
		preset: "linux",
		source: { kind: "blank" },
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 40,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
	},
	"machines.rename": { name: "dev-box", title: "Dev box" },
	"machines.delete": { name: "dev-box", deleteDisks: false, opId: OP },
	"machines.hardware.update": {
		name: "dev-box",
		patch: { vcpus: 4 },
		opId: OP,
	},
	"machines.disks.expand": {
		name: "dev-box",
		target: "vda",
		newSizeGiB: 80,
		opId: OP,
	},
	"machines.disks.add": {
		name: "dev-box",
		sizeGiB: 10,
		bus: "virtio",
		opId: OP,
	},
	"machines.cdrom.set": { name: "dev-box", image: null, opId: OP },
	"machines.snapshots.list": { name: "dev-box" },
	"machines.snapshots.create": {
		name: "dev-box",
		snapshot: "before",
		description: "",
		memory: false,
		opId: OP,
	},
	"machines.snapshots.revert": {
		name: "dev-box",
		snapshot: "before",
		opId: OP,
	},
	"machines.snapshots.delete": {
		name: "dev-box",
		snapshot: "before",
		opId: OP,
	},
	"machines.stats": { name: "dev-box", range: "1h" },
	"machines.statsLive": { name: "dev-box" },
	"machines.logs": { name: "dev-box", source: "events", lines: 100 },
	"machines.console.ticket": { name: "dev-box" },
	"machines.export": {
		name: "dev-box",
		target: "vda",
		format: "raw",
		destination: "exports",
		opId: OP,
	},
	"iso.list": undefined,
	"iso.upload.begin": { name: "a.iso", sizeBytes: 1024 },
	"iso.upload.status": { uploadId: UPLOAD },
	"iso.upload.finish": { uploadId: UPLOAD },
	"iso.upload.abort": { uploadId: UPLOAD },
	"iso.delete": { name: "a.iso", pool: "neo-iso" },
	"iso.download": {
		url: "https://example.org/a.iso",
		name: "a.iso",
		allowLan: false,
	},
	"iso.nas.get": undefined,
	"iso.nas.set": { path: null },
	"iso.nas.browse": { dir: "/mnt/nas" },
	"jobs.list": {},
	"jobs.get": { id: JOB },
	"jobs.watch": { id: JOB },
	"jobs.cancel": { id: JOB },
	// Phase 3 (card 3.0): the Docker contract. Each card that fills a procedure moves it to REAL below.
	"jobs.logTail": { id: JOB, fromLine: 0 },
	"stacks.list": undefined,
	"stacks.watch": undefined,
	"stacks.get": { name: "jellyfin" },
	"stacks.create": {
		opId: OP,
		name: "jellyfin",
		source: { kind: "inline" },
		compose: "services: {}",
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
	},
	"stacks.delete": {
		name: "jellyfin",
		confirm: "jellyfin",
		removeVolumes: false,
		removeProjectDir: false,
		opId: OP,
	},
	"stacks.action": { name: "jellyfin", action: "restart", opId: OP },
	"stacks.deploy": { name: "jellyfin", opId: OP, acknowledge: [] },
	"stacks.rollback": { name: "jellyfin", rev: 1, opId: OP },
	"stacks.approve": { name: "jellyfin", opId: OP, acknowledge: ["privileged"] },
	"stacks.revisions": { name: "jellyfin", limit: 10 },
	"stacks.revisionCompose": { name: "jellyfin", rev: 1 },
	"stacks.compose.get": { name: "jellyfin" },
	"stacks.compose.save": {
		name: "jellyfin",
		text: "services: {}",
		baseSha256: "a".repeat(64),
	},
	"stacks.compose.validate": { text: "services: {}" },
	"stacks.settings.update": { name: "jellyfin", patch: { lanAccess: true } },
	"stacks.env.list": { name: "jellyfin" },
	"stacks.env.set": {
		name: "jellyfin",
		key: "TZ",
		kind: "plain",
		value: "UTC",
	},
	"stacks.env.delete": { name: "jellyfin", key: "TZ" },
	"stacks.env.import": {
		name: "jellyfin",
		text: "TZ=UTC",
		secretsByName: true,
	},
	"stacks.env.export": { name: "jellyfin", includeSecrets: true },
	"stacks.env.reveal": { name: "jellyfin", key: "DB_PASSWORD" },
	"stacks.storage.list": { name: "jellyfin" },
	"stacks.storage.addMount": {
		name: "jellyfin",
		service: "web",
		kind: "nas",
		source: "/mnt/neo/nas/media",
		target: "/media",
		readOnly: true,
	},
	"stacks.storage.removeMount": {
		name: "jellyfin",
		service: "web",
		target: "/media",
	},
	"stacks.git.testAccess": {
		url: "git@github.com:me/r.git",
		branch: "main",
		auth: "deployKey",
		allowLan: false,
	},
	"stacks.git.deployKey": { name: "jellyfin" },
	"stacks.git.dropDraftKey": { draftId: "setup-one-aaaaaaaa" },
	"stacks.git.keepDraftKey": { draftId: "setup-one-aaaaaaaa" },
	"stacks.git.regenerateWebhookSecret": { name: "jellyfin" },
	"stacks.git.pullNow": { name: "jellyfin" },
	"stacks.publishing.get": { name: "jellyfin" },
	"stacks.publishing.addInternal": {
		name: "jellyfin",
		label: "jellyfin",
		service: "web",
		port: 8096,
	},
	"stacks.publishing.updateInternal": {
		name: "jellyfin",
		id: "0123456789ab",
		port: 8096,
	},
	"stacks.publishing.removeInternal": {
		name: "jellyfin",
		id: "0123456789ab",
	},
	"stacks.publishing.setDirect": {
		name: "jellyfin",
		enabled: true,
		service: "web",
		containerPort: 8096,
		hostPort: 8096,
	},
	"stacks.publishing.setLanAccess": { name: "jellyfin", enabled: true },
	"stacks.publishing.hostnames.add": {
		name: "jellyfin",
		spec: {
			label: "jelly",
			zone: "example.net",
			service: "web",
			port: 8096,
			access: { mode: "public" },
		},
	},
	"stacks.publishing.hostnames.update": { id: "h1", enabled: false },
	"stacks.publishing.hostnames.remove": { id: "h1" },
	"stacks.publishing.hostnames.test": { id: "h1" },
	"stacks.paths.browse": { dir: "/srv/stacks" },
	"docker.info": undefined,
	"docker.containers.list": { all: true },
	"docker.containers.action": { id: "abcdef012345", action: "restart" },
	"docker.images.list": undefined,
	"docker.images.pull": { ref: "busybox:1.37", opId: OP },
	"docker.images.remove": { id: "abcdef012345" },
	"docker.images.prune": { all: false },
	"docker.images.checkUpdates": undefined,
	"docker.images.update": { ref: "busybox:1.37", redeploy: false, opId: OP },
	"docker.volumes.list": undefined,
	"docker.volumes.create": { name: "data", driver: "local" },
	"docker.volumes.remove": { name: "data", confirm: "data" },
	"docker.networks.list": undefined,
	"docker.networks.create": { name: "net1", internal: false },
	"docker.networks.remove": { name: "net1" },
	"docker.registries.list": undefined,
	"docker.registries.add": {
		host: "ghcr.io",
		username: "me",
		password: "secret",
		note: "",
	},
	"docker.registries.remove": { id: "r1" },
	"docker.registries.test": { id: "r1" },
	"docker.logs.stream": { tail: 100 },
	"cloudflare.status": undefined,
	"cloudflare.setToken": { token: "x".repeat(40) },
	"cloudflare.removeToken": undefined,
	"cloudflare.createTunnel": { name: "neo-host" },
	"cloudflare.restartTunnel": undefined,
	"cloudflare.logs": { lines: 100 },
	"cloudflare.accessDefaults": {
		teamDomain: "example-team",
		sessionDuration: "24h",
		defaultEmails: ["a@example.com"],
	},
	"cloudflare.panel": {
		enabled: true,
		label: "dev-host",
		zone: "example.net",
		emails: ["a@example.com"],
	},
	"cloudflare.access.providers": undefined,
	"cloudflare.access.setDefault": { idpIds: ["a1"] },
	"cloudflare.hostnames": undefined,
	"cloudflare.config": undefined,
	"backups.docker.get": undefined,
	"backups.docker.update": { enabled: true },
	"backups.docker.initRepository": undefined,
	"backups.docker.revealPassword": {},
	"backups.docker.stack.get": { name: "jellyfin" },
	"backups.docker.stack.set": {
		config: {
			stack: "jellyfin",
			volumes: [],
			projectDir: true,
			stopDuringBackup: false,
		},
	},
	"backups.docker.runNow": { stack: "jellyfin", opId: OP },
	"backups.docker.runs": { limit: 20 },
	"backups.docker.restorePoints": { stack: "jellyfin" },
	"backups.docker.restore": {
		snapshotId: "a1b2c3d4",
		stack: "jellyfin",
		item: { kind: "volume", name: "data" },
		target: "copy",
		confirm: "jellyfin",
		opId: OP,
	},
	"backups.docker.verify": undefined,
};
const PUBLIC = new Set(["auth.loginTotp"]);
// Already real: not a stub.
const REAL = new Set([
	"terminal.targets.list",
	"sshKeys.list",
	"sshKeys.generate",
	"sshKeys.import",
	"sshKeys.delete",
	"sshKeys.setDefault",
	"sshKeys.publicKey",
	"knownHosts.list",
	"knownHosts.remove",
	"totp.status",
	"totp.begin",
	"totp.confirm",
	"totp.disable",
	"auth.loginTotp",
	"terminal.sessions.list",
	"terminal.sessions.watch",
	"terminal.sessions.create",
	"terminal.sessions.rename",
	"terminal.sessions.kill",
	"terminal.sessions.detach",
	"terminal.sessions.push",
	"terminal.sessions.gone",
	"terminal.events",
	"terminal.history",
	"terminal.settings.get",
	"terminal.settings.set",
	"terminal.settings.quickStarts.add",
	"terminal.settings.quickStarts.rename",
	"terminal.settings.quickStarts.remove",
	// 2a.5 (tested in jobs.test.ts)
	"jobs.list",
	"jobs.get",
	"jobs.watch",
	"jobs.cancel",
	// 2a.16 (tested in machines.test.ts)
	"machines.list",
	"machines.watch",
	"machines.get",
	"machines.capacity",
	"machines.power",
	"machines.rename",
	// 2a.12 (tested in machines.test.ts)
	"machines.hardware.update",
	"machines.disks.expand",
	"machines.disks.add",
	"machines.cdrom.set",
	// 2a.13 (tested in machines.test.ts)
	"machines.snapshots.list",
	"machines.snapshots.create",
	"machines.snapshots.revert",
	"machines.snapshots.delete",
	// 2a.14 (tested in machines.test.ts)
	"machines.stats",
	"machines.statsLive",
	"machines.logs",
	// 2a.11 (tested in machines.test.ts and jobs/kinds/machine-create.test.ts)
	"machines.create",
	// 2a.15 (tested in routers/machines-console.test.ts and console/ws.test.ts)
	"machines.console.ticket",
	// 2a.10 (tested in iso/route.test.ts)
	"machines.delete",
	"iso.list",
	"iso.upload.begin",
	"iso.upload.status",
	"iso.upload.finish",
	"iso.upload.abort",
	"iso.delete",
	// 2b.1 (tested in machines/start-export.test.ts)
	"machines.export",
	// 2b.2 (tested in iso/download-route.test.ts)
	"iso.download",
	"iso.nas.get",
	"iso.nas.set",
	"iso.nas.browse",
	// 3.3 (tested in routers/stacks.test.ts)
	"stacks.list",
	"stacks.watch",
	"stacks.get",
	"stacks.create",
	"stacks.delete",
	"stacks.action",
	"stacks.deploy",
	"stacks.rollback",
	"stacks.approve",
	"stacks.settings.update",
	"jobs.logTail",
	"stacks.revisions",
	"stacks.revisionCompose",
	"stacks.compose.get",
	"stacks.compose.save",
	"stacks.compose.validate",
	"stacks.paths.browse",
	// 3.6 (tested in routers/stacks.test.ts)
	"stacks.env.list",
	"stacks.env.set",
	"stacks.env.delete",
	"stacks.env.import",
	"stacks.env.export",
	"stacks.env.reveal",
	// 3.4 (tested in routers/stacks.test.ts)
	"stacks.git.testAccess",
	"stacks.git.deployKey",
	"stacks.git.dropDraftKey",
	"stacks.git.keepDraftKey",
	"stacks.git.regenerateWebhookSecret",
	"stacks.git.pullNow",
	// 3.9 (tested in routers/docker.test.ts)
	"docker.info",
	"docker.containers.list",
	"docker.containers.action",
	"docker.images.list",
	"docker.images.pull",
	"docker.images.remove",
	"docker.images.prune",
	"docker.images.checkUpdates",
	"docker.images.update",
	"docker.volumes.list",
	"docker.volumes.create",
	"docker.volumes.remove",
	"docker.networks.list",
	"docker.networks.create",
	"docker.networks.remove",
	"docker.registries.list",
	"docker.registries.add",
	"docker.registries.remove",
	"docker.registries.test",
	"docker.logs.stream",
	"stacks.storage.list",
	"stacks.storage.addMount",
	"stacks.storage.removeMount",
	"stacks.publishing.hostnames.add",
	"stacks.publishing.hostnames.update",
	"stacks.publishing.hostnames.remove",
	"stacks.publishing.hostnames.test",
	"cloudflare.status",
	"cloudflare.setToken",
	"cloudflare.removeToken",
	"cloudflare.createTunnel",
	"cloudflare.restartTunnel",
	"cloudflare.logs",
	"cloudflare.accessDefaults",
	"cloudflare.panel",
	"cloudflare.access.providers",
	"cloudflare.access.setDefault",
	"cloudflare.hostnames",
	"cloudflare.config",
	"stacks.publishing.get",
	"stacks.publishing.addInternal",
	"stacks.publishing.updateInternal",
	"stacks.publishing.removeInternal",
	"stacks.publishing.setDirect",
	"stacks.publishing.setLanAccess",
]);

const signedIn = {
	session: { id: "s1" },
	network: "lan",
	peer: "127.0.0.1",
	policy: { transportMode: () => "interim" },
	deps: {
		db: policyDb,
		config: { features: [] },
		auth: { isActive: () => true },
	},
	csrf: { valid: () => true },
	csrfHeader: "csrf",
} as unknown as Context;
const signedOut = {
	session: null,
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

const procedures = appRouter._def.procedures as unknown as Record<
	string,
	{ _def: { type: "query" | "mutation" | "subscription" } }
>;

// Calls a procedure the way a client would, a subscription up to its first message.
async function call(path: string, ctx: Context): Promise<unknown> {
	const target = path
		.split(".")
		.reduce<unknown>(
			(node, key) => (node as Record<string, unknown>)[key],
			appRouter.createCaller(ctx),
		) as (input: unknown) => Promise<unknown>;
	const result = await target(CONTRACT[path]);
	if (procedures[path]?._def.type !== "subscription") return result;
	return (result as AsyncIterable<unknown>)[Symbol.asyncIterator]().next();
}

function neoCode(error: unknown): string | undefined {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError ? cause.code : undefined;
}

const codeOf = (path: string, ctx: Context) =>
	call(path, ctx).then(
		() => undefined,
		(error: unknown) => neoCode(error),
	);

describe("phase 1 router stubs", () => {
	test("every contract procedure is in AppRouter, with the right kind", () => {
		for (const path of Object.keys(CONTRACT)) {
			expect(procedures[path], path).toBeDefined();
		}
		const subscriptions = Object.keys(procedures).filter(
			(path) => procedures[path]?._def.type === "subscription",
		);
		expect(subscriptions).toEqual(
			expect.arrayContaining(["terminal.sessions.watch", "terminal.events"]),
		);
	});

	test.each(Object.keys(CONTRACT).filter((path) => !REAL.has(path)))(
		"%s throws UNAVAILABLE when signed in",
		async (path) => {
			expect(await codeOf(path, signedIn)).toBe("UNAVAILABLE");
		},
	);

	test.each(Object.keys(CONTRACT).filter((path) => !PUBLIC.has(path)))(
		"%s throws UNAUTHENTICATED when signed out",
		async (path) => {
			expect(await codeOf(path, signedOut)).toBe("UNAUTHENTICATED");
		},
	);

	test("terminal.targets.list offers the host", async () => {
		expect(await call("terminal.targets.list", signedIn)).toEqual([
			{ id: "host", label: "This host", kind: "host" },
		]);
	});

	test("the VM subscriptions are subscriptions", () => {
		const subscriptions = Object.keys(procedures).filter(
			(path) => procedures[path]?._def.type === "subscription",
		);
		expect(subscriptions).toEqual(
			expect.arrayContaining([
				"machines.watch",
				"machines.statsLive",
				"jobs.watch",
			]),
		);
	});

	test("a VM mutation needs the CSRF token", async () => {
		const noToken = {
			...signedIn,
			csrf: { valid: () => false },
		} as unknown as Context;
		for (const path of [
			"machines.power",
			"machines.create",
			"iso.delete",
			"jobs.cancel",
		]) {
			const code = await call(path, noToken).then(
				() => undefined,
				(error: unknown) => (error as { code?: string }).code,
			);
			expect(code, path).toBe("FORBIDDEN");
		}
	});

	test("the console ticket follows the terminal's transport rule", async () => {
		const audited: string[] = [];
		const lan = {
			...signedIn,
			peer: "192.168.1.20",
			ip: "192.168.1.20",
			network: "lan",
			consoleRefusal: (reason: string) => audited.push(reason),
		} as unknown as Context;
		const code = await call("machines.console.ticket", lan).then(
			() => undefined,
			(error: unknown) => (error as { code?: string }).code,
		);
		expect(code).toBe("FORBIDDEN");
		expect(audited).toEqual(["transport"]);
	});

	test("hostile VM input is refused before the stub runs", async () => {
		const caller = appRouter.createCaller(signedIn);
		await expect(caller.machines.get({ name: "-rf" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			caller.machines.power({ name: "a/b", action: "start", opId: OP }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.iso.delete({ name: "../x.iso", pool: "neo-iso" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(caller.jobs.get({ id: "short" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("hostile input is refused before the stub runs", async () => {
		const caller = appRouter.createCaller(signedIn);
		await expect(
			caller.terminal.sessions.create({ target: "host", cwd: "relative" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.terminal.history({ id: "../x", lines: 10 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("phase 3 Docker contract stubs", () => {
	test("the Docker subscriptions are subscriptions", () => {
		const subscriptions = Object.keys(procedures).filter(
			(path) => procedures[path]?._def.type === "subscription",
		);
		expect(subscriptions).toEqual(
			expect.arrayContaining([
				"stacks.watch",
				"docker.logs.stream",
				"jobs.logTail",
			]),
		);
	});

	test("a Docker mutation needs the CSRF token", async () => {
		const noToken = {
			...signedIn,
			csrf: { valid: () => false },
		} as unknown as Context;
		for (const path of [
			"stacks.create",
			"stacks.deploy",
			"stacks.env.set",
			"docker.images.prune",
			"docker.volumes.remove",
			"cloudflare.createTunnel",
			"backups.docker.runNow",
		]) {
			const code = await call(path, noToken).then(
				() => undefined,
				(error: unknown) => (error as { code?: string }).code,
			);
			expect(code, path).toBe("FORBIDDEN");
		}
	});

	test("hostile Docker input is refused before the stub runs", async () => {
		const caller = appRouter.createCaller(signedIn);
		await expect(caller.stacks.get({ name: "neo" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(caller.stacks.get({ name: "-rf" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			caller.docker.containers.action({ id: "-rf", action: "kill" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.docker.images.pull({ ref: "--rm", opId: OP }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.docker.networks.create({
				name: "n",
				subnet: "172.30.0.0/24",
				internal: false,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.stacks.git.testAccess({
				url: "ext::sh -c x",
				branch: "main",
				auth: "none",
				allowLan: false,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.stacks.compose.save({
				name: "jellyfin",
				text: "x",
				baseSha256: "nothex",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});
