import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { type FeatureId, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { buildZip } from "../files/zip-test-support.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const PASSWORD = "correct horse battery";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

async function setup(
	features: FeatureId[] = ["home", "terminal"],
	files = true,
) {
	const clock = { now: T0 };
	const root = mkdtempSync(join(tmpdir(), "neo-files-router-"));
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(db, T0);
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => clock.now,
			config: { origins: [], features, version: "1", cookieSecure: "false" },
		},
		csrf,
		services: files ? { files: service } : {},
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1" as string | undefined,
		forwardedProto: undefined as string | undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => clock.now),
		csrfHeader: csrf.token(session.id) as string | undefined,
	} as unknown as Context;
	cleanup.push(() => {
		db.$client.close();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		clock,
		ctx,
		caller: appRouter.createCaller(ctx),
		allRows: () => db.select().from(audit).all(),
		rows: () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("files.")),
	};
}

describe("files router", () => {
	test("read with noFollow refuses a link (N-2)", async () => {
		const t = await setup();
		writeFileSync(join(t.root, "a.txt"), "plain");
		symlinkSync("a.txt", join(t.root, "l"));
		expect(await t.caller.files.read({ path: "/l" })).toMatchObject({
			kind: "text",
		});
		await expect(
			t.caller.files.read({ path: "/l", noFollow: true }),
		).rejects.toBeDefined();
	});

	test("lists, reads, saves, creates, renames and deletes, and audits every change with paths only", async () => {
		const t = await setup();
		writeFileSync(join(t.root, "a.txt"), "SECRET CONTENT");
		const { entries } = await t.caller.files.list({ path: "/" });
		expect(entries.map((e) => e.name)).toEqual(["a.txt"]);
		const read = await t.caller.files.read({ path: "/a.txt" });
		if (read.kind !== "text") throw new Error("text expected");
		const saved = await t.caller.files.save({
			path: "/a.txt",
			content: "NEW SECRET",
			token: read.token,
			force: false,
		});
		expect(saved.status).toBe("saved");
		await t.caller.files.create({ path: "/dir", kind: "dir" });
		await t.caller.files.create({ path: "/n.txt", kind: "file" });
		await t.caller.files.rename({ from: "/n.txt", to: "/dir/n.txt" });
		await t.caller.files.remove({ path: "/dir", recursive: true });
		expect(readFileSync(join(t.root, "a.txt"), "utf8")).toBe("NEW SECRET");
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			["files.write", "/a.txt"],
			["files.mkdir", "/dir"],
			["files.create", "/n.txt"],
			["files.rename", "/n.txt -> /dir/n.txt"],
			["files.delete.recursive", "/dir"],
		]);
		expect(t.rows().every((r) => r.actor === t.ctx.session?.ownerId)).toBe(
			true,
		);
		expect(JSON.stringify(t.rows())).not.toContain("SECRET");
	});

	test("a conflict is an answer, audited as a conflict; a failure is audited as failed", async () => {
		const t = await setup();
		writeFileSync(join(t.root, "a.txt"), "one");
		const stale = await t.caller.files.save({
			path: "/a.txt",
			content: "x",
			token: "1:1",
			force: false,
		});
		expect(stale).toMatchObject({ status: "conflict", reason: "modified" });
		await expect(
			t.caller.files.remove({ path: "/missing", recursive: false }),
		).rejects.toMatchObject({ code: "NOT_FOUND", message: "Not found" });
		await expect(
			t.caller.files.create({ path: "/a.txt", kind: "file" }),
		).rejects.toMatchObject({ code: "CONFLICT", message: "Already exists" });
		expect(t.rows().map((r) => r.action)).toEqual([
			"files.write.conflict",
			"files.delete.failed",
			"files.create.failed",
		]);
	});

	test("input that is not a normalised absolute path never reaches the host", async () => {
		const t = await setup();
		for (const path of [
			"relative",
			"/a/../b",
			"/a//b",
			"/a/",
			"/a\0b",
			"/a\nb",
			"",
		]) {
			await expect(
				t.caller.files.list({ path }),
				JSON.stringify(path),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
		await expect(
			t.caller.files.rename({ from: "/a", to: "/b/../c" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.files.save({
				path: "/a",
				content: "x".repeat(2 * 1024 * 1024 + 1),
				token: "1:1",
				force: false,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("obeys the transport rule of the terminal, reads and changes alike", async () => {
		const t = await setup();
		t.ctx.peer = "192.168.1.20";
		for (const call of [
			() => t.caller.files.home(),
			() => t.caller.files.list({ path: "/" }),
			() => t.caller.files.read({ path: "/a" }),
			() => t.caller.files.create({ path: "/x", kind: "file" }),
			() => t.caller.files.remove({ path: "/x", recursive: false }),
		]) {
			await expect(call()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: TRANSPORT_REFUSED_MESSAGE,
			});
		}
		t.ctx.peer = "127.0.0.1";
		t.ctx.forwardedProto = "http";
		await expect(t.caller.files.home()).rejects.toMatchObject({
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		t.ctx.forwardedProto = "https";
		await expect(t.caller.files.home()).resolves.toMatchObject({
			user: "tester",
		});
		expect(t.allRows().map((r) => r.action)).toContain(
			"terminal.refused transport",
		);
	});

	test("needs no fresh login: the same sign-in hours later still works", async () => {
		const t = await setup();
		t.clock.now = T0 + 13 * HOUR;
		await expect(t.caller.files.list({ path: "/" })).resolves.toBeDefined();
		await expect(
			t.caller.files.create({ path: "/x", kind: "file" }),
		).resolves.toBeDefined();
	});

	test("a change needs the CSRF token and a session", async () => {
		const t = await setup();
		t.ctx.csrfHeader = undefined;
		await expect(
			t.caller.files.create({ path: "/x", kind: "file" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "CSRF token missing or wrong",
		});
		// a read has no token to send
		await expect(t.caller.files.list({ path: "/" })).resolves.toBeTruthy();
		t.ctx.session = null;
		await expect(t.caller.files.list({ path: "/" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	test("answers UNAVAILABLE without the terminal feature or without a helper", async () => {
		const off = await setup(["home"]);
		await expect(off.caller.files.list({ path: "/" })).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		const none = await setup(["home", "terminal"], false);
		await expect(none.caller.files.home()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Files are not available",
		});
	});
});

describe("files.info and files.count", () => {
	test("describe a file and count a folder, as reads that write no audit row", async () => {
		const t = await setup();
		mkdirSync(join(t.root, "p/sub"), { recursive: true });
		writeFileSync(join(t.root, "p/a.txt"), "12345");
		const info = await t.caller.files.info({ path: "/p/a.txt" });
		expect(info).toMatchObject({
			name: "a.txt",
			type: "file",
			size: 5,
			link: null,
			uid: expect.any(Number),
			gid: expect.any(Number),
		});
		expect(info).toHaveProperty("owner");
		expect(info).toHaveProperty("group");
		expect(await t.caller.files.count({ path: "/p" })).toEqual({
			bytes: 5,
			files: 1,
			folders: 1,
			unreadable: 0,
			complete: true,
		});
		expect(t.rows()).toEqual([]);
	});

	test("say UNAVAILABLE without the terminal feature", async () => {
		const off = await setup(["home"]);
		for (const call of [
			() => off.caller.files.info({ path: "/" }),
			() => off.caller.files.count({ path: "/" }),
		]) {
			await expect(call()).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		}
	});
});

describe("files.tree and files.grep", () => {
	test("list and search a folder, as reads that write no audit row", async () => {
		const t = await setup();
		mkdirSync(join(t.root, "p/sub"), { recursive: true });
		writeFileSync(join(t.root, "p/a.txt"), "one\nneedle\nthree\n");
		writeFileSync(join(t.root, "p/sub/b.txt"), "nothing\n");
		const tree = await t.caller.files.tree({ path: "/p" });
		expect(tree.entries.map((e) => e.path).sort()).toEqual([
			"a.txt",
			"sub",
			"sub/b.txt",
		]);
		const found = await t.caller.files.grep({
			path: "/p",
			pattern: "needle",
			literal: true,
		});
		expect(found.matches).toEqual([
			{
				path: "a.txt",
				line: 2,
				text: "needle",
				before: "one",
				after: "three",
			},
		]);
		expect(t.rows()).toEqual([]);
	});

	test("limits are checked before the host is asked", async () => {
		const t = await setup();
		for (const call of [
			() => t.caller.files.tree({ path: "/p", maxDepth: 5 }),
			() => t.caller.files.tree({ path: "/p", maxDepth: 0 }),
			() => t.caller.files.tree({ path: "/p", maxEntries: 501 }),
			() => t.caller.files.grep({ path: "/p", pattern: "" }),
			() => t.caller.files.grep({ path: "/p", pattern: "x", maxMatches: 201 }),
			() => t.caller.files.grep({ path: "/p", pattern: "x", skip: ["../x"] }),
			() => t.caller.files.grep({ path: "/p", pattern: "x", skip: ["/x"] }),
			() => t.caller.files.grep({ path: "relative", pattern: "x" }),
			() => t.caller.files.tree({ path: "/p/../q" }),
		]) {
			await expect(call()).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
	});

	test("a pattern the host refuses is the host's own message", async () => {
		const t = await setup();
		mkdirSync(join(t.root, "p"));
		await expect(
			t.caller.files.grep({ path: "/p", pattern: "(oops" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "That is not a valid regular expression",
		});
	});

	test("obey the gate of the other reads: transport rule, session", async () => {
		const t = await setup();
		t.ctx.peer = "192.168.1.20";
		for (const call of [
			() => t.caller.files.tree({ path: "/" }),
			() => t.caller.files.grep({ path: "/", pattern: "x" }),
		]) {
			await expect(call()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: TRANSPORT_REFUSED_MESSAGE,
			});
		}
		t.ctx.peer = "127.0.0.1";
		t.ctx.session = null;
		await expect(t.caller.files.tree({ path: "/" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});
});

describe("files.extract", () => {
	const input = {
		path: "/site.zip",
		target: "folder" as const,
		onConflict: "ask" as const,
		removeZip: false,
	};
	const zipOf = (names: Record<string, string>) =>
		buildZip(
			Object.entries(names).map(([name, text]) => ({
				name,
				data: Buffer.from(text),
			})),
		);

	test("unpacks a zip and audits the counts with the path, never a name or a content", async () => {
		const t = await setup();
		writeFileSync(
			join(t.root, "site.zip"),
			zipOf({ "a.txt": "SECRET CONTENT", "sub/SECRETNAME.txt": "two" }),
		);
		const result = await t.caller.files.extract(input);
		expect(result).toMatchObject({
			status: "done",
			dir: "/site",
			files: 2,
			dirs: 1,
			skippedTotal: 0,
		});
		expect(readFileSync(join(t.root, "site/a.txt"), "utf8")).toBe(
			"SECRET CONTENT",
		);
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			[
				"files.extract",
				"/site.zip (2 files, 1 folders, 0 skipped, 0 replaced)",
			],
		]);
		expect(JSON.stringify(t.rows())).not.toContain("SECRET");
		expect(t.rows()[0]?.actor).toBe(t.ctx.session?.ownerId);
	});

	test("an answer with conflicts is audited as such and writes nothing", async () => {
		const t = await setup();
		writeFileSync(join(t.root, "site.zip"), zipOf({ "a.txt": "new" }));
		writeFileSync(join(t.root, "a.txt"), "old");
		const result = await t.caller.files.extract({ ...input, target: "here" });
		expect(result).toEqual({
			status: "conflicts",
			conflicts: ["a.txt"],
			total: 1,
		});
		expect(readFileSync(join(t.root, "a.txt"), "utf8")).toBe("old");
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			["files.extract.conflicts", "/site.zip (1 conflicts)"],
		]);
	});

	test("a refused zip is audited as failed, with the path only", async () => {
		const t = await setup();
		writeFileSync(join(t.root, "site.zip"), zipOf({ "../evil.txt": "x" }));
		await expect(t.caller.files.extract(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			["files.extract.failed", "/site.zip"],
		]);
		expect(existsSync(join(t.root, "evil.txt"))).toBe(false);
	});

	test("removeZip deletes the zip after a done answer", async () => {
		const t = await setup();
		writeFileSync(join(t.root, "site.zip"), zipOf({ "a.txt": "x" }));
		await t.caller.files.extract({ ...input, removeZip: true });
		expect(existsSync(join(t.root, "site.zip"))).toBe(false);
	});

	test("input that is not a normalised absolute path or a known target never reaches the host", async () => {
		const t = await setup();
		await expect(
			t.caller.files.extract({ ...input, path: "site.zip" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.files.extract({ ...input, path: "/a/../site.zip" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.files.extract({ ...input, target: "elsewhere" as "here" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(t.rows()).toEqual([]);
	});

	test("obeys the gate of files.create: transport rule, CSRF and a session", async () => {
		const t = await setup();
		t.ctx.peer = "192.168.1.20";
		await expect(t.caller.files.extract(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		t.ctx.peer = "127.0.0.1";
		t.ctx.csrfHeader = undefined;
		await expect(t.caller.files.extract(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "CSRF token missing or wrong",
		});
		t.ctx.session = null;
		await expect(t.caller.files.extract(input)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});
});
