import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createFakeSftpServer,
	createHost,
	type FakeSftpOptions,
	type FakeSftpServer,
	type RemoteExit,
	type RemoteProcess,
} from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { signIn } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { audit } from "../db/schema.js";
import type { FreezeSource } from "../drop/links.js";
import { createLocalExecutor } from "../files/executor.js";
import { MachineFiles } from "../files/machines.js";
import { ServerFiles } from "../files/servers.js";
import { FilesService } from "../files/service.js";
import { servers, WHO } from "../ssh-servers/test-support.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

// The files router with `where.server`: the host's own files lie next to the server's, under the same names, and are never
// read or changed.

const PASSWORD = "correct horse battery";
const UNSUPPORTED = "Not available for files on servers yet.";

let hostRoot = "";
let remote = "";
let s: ReturnType<typeof servers>;
let files: ServerFiles;
let id = "";
let ctx: Context;
const fakes: FakeSftpServer[] = [];
const refused = vi.fn();
let fakeOptions: Omit<FakeSftpOptions, "root"> = {};
const openSftp = vi.fn(async (_target: string): Promise<RemoteProcess> => {
	const fake = createFakeSftpServer({ root: remote, ...fakeOptions });
	fakes.push(fake);
	const exited = new Promise<RemoteExit>((resolve) => {
		fake.io.stdout.once("close", () => resolve({ code: 0, stderr: "" }));
	});
	return { ...fake.io, exited, kill: () => fake.close() };
});

beforeEach(async () => {
	hostRoot = mkdtempSync(join(tmpdir(), "neo-router-host-"));
	remote = mkdtempSync(join(tmpdir(), "neo-router-server-"));
	writeFileSync(join(hostRoot, "a.txt"), "of the host");
	writeFileSync(join(remote, "a.txt"), "of the server");
	openSftp.mockClear();
	refused.mockClear();
	fakeOptions = {};
	s = servers();
	id = (await s.service.add(s.addInput(), WHO)).id;
	files = new ServerFiles({
		store: s.store,
		registry: { get: () => undefined },
		driver: () => ({ openSftp }),
	});
	const auth = createAuth(s.db, { now: () => s.clock.now });
	await auth.setupWithToken(issueSetupToken(s.db, s.clock.now), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(s.db, s.clock.now);
	const host = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root: hostRoot, user: "tester" }),
	});
	const machines = new MachineFiles({
		host: () => host,
		registry: { get: () => undefined },
		driver: () => ({}) as never,
		vmsEnabled: () => false,
		servers: () => files,
	});
	ctx = {
		deps: {
			db: s.db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => s.clock.now,
			config: {
				origins: [],
				features: ["home", "terminal", "terminal.servers"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		services: {
			files: host,
			machineFiles: machines,
			access: { refused },
			archiveTickets: { issue: () => "ticket" },
		},
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(s.db, () => s.clock.now),
		csrfHeader: csrf.token(session.id),
	} as unknown as Context;
});
afterEach(async () => {
	await files.close();
	for (const fake of fakes.splice(0)) fake.close();
	s.close();
	rmSync(hostRoot, { recursive: true, force: true });
	rmSync(remote, { recursive: true, force: true });
});

const caller = (over: Partial<Context> = {}) =>
	appRouter.createCaller({ ...ctx, ...over }).files;
const filesAudit = () =>
	s.db
		.select()
		.from(audit)
		.all()
		.filter((row) => row.action.startsWith("files."))
		.map((row) => `${row.action} ${row.target}`);
const hostUntouched = () => {
	expect(readFileSync(join(hostRoot, "a.txt"), "utf8")).toBe("of the host");
	expect(existsSync(join(hostRoot, "new"))).toBe(false);
};

describe("the files router with a saved server", () => {
	test("reads and changes go to the server, and the audit names it", async () => {
		const c = caller();
		await expect(c.home({ server: id })).resolves.toMatchObject({
			machine: "web-02",
			capabilities: { zip: false, search: false },
		});
		await expect(c.list({ path: "/", server: id })).resolves.toMatchObject({
			entries: [{ name: "a.txt" }],
		});
		await expect(c.stat({ path: "/a.txt", server: id })).resolves.toMatchObject(
			{ type: "file", size: 13 },
		);
		await expect(c.info({ path: "/a.txt", server: id })).resolves.toMatchObject(
			{ name: "a.txt", owner: null },
		);
		const read = await c.read({ path: "/a.txt", server: id });
		expect(read).toMatchObject({ kind: "text", content: "of the server" });
		if (read.kind !== "text") throw new Error("not text");

		await c.create({ path: "/new", kind: "dir", server: id });
		await c.save({
			path: "/a.txt",
			content: "changed",
			token: read.token,
			server: id,
		});
		await c.rename({
			from: "/a.txt",
			to: "/new/b.txt",
			server: id,
		});
		expect(readFileSync(join(remote, "new", "b.txt"), "utf8")).toBe("changed");
		await c.remove({ path: "/new", recursive: true, server: id });
		expect(existsSync(join(remote, "new"))).toBe(false);
		hostUntouched();
		expect(filesAudit()).toEqual([
			"files.mkdir server web-02:/new",
			"files.write server web-02:/a.txt",
			"files.rename server web-02:/a.txt -> server web-02:/new/b.txt",
			"files.delete.recursive server web-02:/new",
		]);
	});

	test("what servers cannot do is refused, never answered from the host, and opens no connection", async () => {
		const c = caller();
		const at = { path: "/", server: id };
		const calls: Array<() => Promise<unknown>> = [
			() => c.count(at),
			() => c.tree({ ...at, maxDepth: 2, maxEntries: 10 }),
			() => c.grep({ ...at, pattern: "host" }),
			() => c.copy({ from: "/a.txt", to: "/new", server: id }),
			() =>
				c.extract({
					path: "/a.txt",
					target: "folder",
					onConflict: "ask",
					removeZip: false,
					server: id,
				}),
			() => c.archivePrepare({ dir: "/", names: ["a.txt"], server: id }),
		];
		for (const call of calls) await expect(call()).rejects.toThrow(UNSUPPORTED);
		expect(openSftp).not.toHaveBeenCalled();
		hostUntouched();
	});

	test("shells on view lets a server be read and nothing on it be changed", async () => {
		const policy = readPolicy(s.db);
		policy.levels.shells.lan = "view";
		writePolicy(s.db, policy, "owner1", s.clock.now);
		const c = caller();
		await expect(c.list({ path: "/", server: id })).resolves.toBeDefined();
		const read = await c.read({ path: "/a.txt", server: id });
		const token = read.kind === "text" ? read.token : "";
		openSftp.mockClear();
		const changes: Array<() => Promise<unknown>> = [
			() => c.create({ path: "/new", kind: "file", server: id }),
			() =>
				c.save({
					path: "/a.txt",
					content: "no",
					token,
					force: true,
					server: id,
				}),
			() =>
				c.rename({
					from: "/a.txt",
					to: "/new",
					server: id,
				}),
			() => c.remove({ path: "/a.txt", recursive: false, server: id }),
		];
		for (const change of changes)
			await expect(change()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(readFileSync(join(remote, "a.txt"), "utf8")).toBe("of the server");
		expect(existsSync(join(remote, "new"))).toBe(false);
		expect(refused).toHaveBeenCalledTimes(changes.length);
		expect(refused.mock.calls[0]?.slice(0, 2)).toEqual([
			"shells change",
			"127.0.0.1",
		]);

		policy.levels.shells.lan = "hidden";
		writePolicy(s.db, policy, "owner1", s.clock.now);
		await expect(c.list({ path: "/", server: id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		// the host's files do not need `shells`
		await expect(c.list({ path: "/" })).resolves.toBeDefined();
	});

	test("the Assistant and API tokens reach no server", async () => {
		for (const over of [
			{ assistant: { chatId: "c1" } },
			{ apiToken: { id: "t1", name: "claude" } },
		] as Array<Partial<Context>>) {
			await expect(
				caller(over).list({ path: "/", server: id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				caller(over).remove({ path: "/a.txt", recursive: false, server: id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(openSftp).not.toHaveBeenCalled();
		expect(existsSync(join(remote, "a.txt"))).toBe(true);
	});

	const shareOf = (copy: (source: FreezeSource, path: string) => unknown) => {
		const shareFromFiles = vi.fn(async (source: FreezeSource, path: string) => {
			await copy(source, path);
			return {
				state: "running" as const,
				jobId: "j1",
				copiedBytes: 0,
				totalBytes: 1,
			};
		});
		const drop = { devices: { touch: () => "d1" }, links: { shareFromFiles } };
		const call = () =>
			appRouter
				.createCaller({
					...ctx,
					services: { ...ctx.services, drop: drop as never },
				})
				.drop.links.shareFromFiles({ path: "/a.txt", server: id });
		return { call, shareFromFiles };
	};

	test("a share link needs Files on this network, like a download", async () => {
		const policy = readPolicy(s.db);
		policy.levels.files.lan = "hidden";
		writePolicy(s.db, policy, "owner1", s.clock.now);
		const share = shareOf(() => {});
		await expect(share.call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(share.shareFromFiles).not.toHaveBeenCalled();
		expect(openSftp).not.toHaveBeenCalled();
		expect(refused.mock.calls[0]?.slice(0, 2)).toEqual([
			"files view",
			"127.0.0.1",
		]);
	});

	test("a share link of a file the account may not read says so", async () => {
		fakeOptions = {
			intercept: (req) => (req.type === 3 ? { code: 3 } : undefined),
		};
		const share = shareOf((source, path) => source.download(path));
		await expect(share.call()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Permission denied for user",
		});
	});

	test("a share link for a server's file copies it from the server, not the host's file of that name", async () => {
		let copied = "";
		let given: unknown;
		const shareFromFiles = vi.fn(
			async (source: FreezeSource, path: string, options: unknown) => {
				given = options;
				const { size } = await source.stat(path);
				const file = await source.download(path);
				const chunks: Buffer[] = [];
				for await (const chunk of file.body) chunks.push(chunk as Buffer);
				file.done();
				copied = Buffer.concat(chunks).toString("utf8");
				return {
					state: "running" as const,
					jobId: "j1",
					copiedBytes: 0,
					totalBytes: size,
				};
			},
		);
		const drop = { devices: { touch: () => "d1" }, links: { shareFromFiles } };
		await appRouter
			.createCaller({
				...ctx,
				services: { ...ctx.services, drop: drop as never },
			})
			.drop.links.shareFromFiles({ path: "/a.txt", server: id });
		expect(copied).toBe("of the server");
		// which server it was is not an option of the link
		expect(given).toEqual({});
	});
});
