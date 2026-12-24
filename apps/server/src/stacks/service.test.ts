import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { job, stack, stackRevision } from "../db/schema.js";
import { sha256Hex } from "./compose-file.js";
import { seedMockStacks } from "./mock-seed.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

describe("StackService.create", () => {
	test("create inline writes compose.yaml and lists the stack stopped", async () => {
		const result = await h.service.create(inlineInput("hello"));
		expect(result).toEqual({ name: "hello", jobId: null });
		const file = join(h.dirs.projects, "hello", "compose.yaml");
		expect(readFileSync(file, "utf8")).toBe(SIMPLE_COMPOSE);
		expect(statSync(file).mode & 0o777).toBe(0o664);
		const list = await h.service.list();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			name: "hello",
			source: "inline",
			state: "stopped",
			containers: { up: 0, total: 0 },
			lastDeploy: null,
			pendingApproval: false,
			internalUrl: null,
		});
	});

	test("a duplicate name is CONFLICT", async () => {
		await h.service.create(inlineInput("dup"));
		await expect(h.service.create(inlineInput("dup"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("a compose project of that name outside neod is CONFLICT", async () => {
		// The Docker mock runs the dummy's projects (jellyfin, nextcloud, ...) without any neo row.
		await expect(h.service.create(inlineInput("jellyfin"))).rejects.toThrow(
			/a compose project named jellyfin already runs; pick another name/,
		);
		expect(await h.service.list()).toEqual([]);
	});

	test("the same opId twice creates one stack", async () => {
		const input = inlineInput("once");
		const [a, b] = await Promise.all([
			h.service.create(input),
			h.service.create(input),
		]);
		expect(a).toEqual(b);
		expect(await h.service.list()).toHaveLength(1);
	});

	test("an existing project folder is CONFLICT and is left alone", async () => {
		mkdirSync(join(h.dirs.projects, "taken"), { recursive: true });
		writeFileSync(join(h.dirs.projects, "taken", "keep.txt"), "mine");
		await expect(h.service.create(inlineInput("taken"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			readFileSync(join(h.dirs.projects, "taken", "keep.txt"), "utf8"),
		).toBe("mine");
	});

	test("a directory source is never written and a folder is used by one stack only", async () => {
		const dir = join(h.dirs.base, "owner-apps", "blog");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "compose.yaml");
		writeFileSync(file, SIMPLE_COMPOSE);
		const before = statSync(file).mtimeMs;
		const input = inlineInput("blog", {
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			compose: undefined,
		});
		await h.service.create(input);
		expect(statSync(file).mtimeMs).toBe(before);
		expect(existsSync(join(h.dirs.projects, "blog"))).toBe(false);
		await expect(
			h.service.create({ ...input, name: "blog2", opId: opId() }),
		).rejects.toThrow(/already belongs to the stack blog/);
		const detail = await h.service.get("blog");
		expect(detail?.projectDir).toBe(dir);
		expect(detail?.composeFile).toBe(file);
	});

	test("a directory source outside the allowed roots is INVALID", async () => {
		await expect(
			h.service.create(
				inlineInput("evil", {
					source: {
						kind: "directory",
						path: "/etc",
						composeFile: "compose.yaml",
					},
					compose: undefined,
				}),
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a failure while creating leaves no row and no folder", async () => {
		h.service.createSteps = () => {
			throw new NeoError("INVALID", "boom");
		};
		await expect(h.service.create(inlineInput("failing"))).rejects.toThrow(
			/boom/,
		);
		expect(await h.service.list()).toEqual([]);
		expect(existsSync(join(h.dirs.projects, "failing"))).toBe(false);
	});
});

// final review I-1: the Assistant's file tools confine a directory stack to its folder's real path, judged by the creation rule
describe("StackService.directoryFolder", () => {
	const createDirectory = async (name: string, path: string) => {
		await h.service.create(
			inlineInput(name, {
				source: { kind: "directory", path, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
	};

	test("a folder that is a link inside the roots answers its real path", async () => {
		const real = join(h.dirs.base, "owner-apps", "real");
		mkdirSync(real, { recursive: true });
		writeFileSync(join(real, "compose.yaml"), SIMPLE_COMPOSE);
		const linked = join(h.dirs.base, "owner-apps", "linked");
		symlinkSync(real, linked);
		await createDirectory("linked", linked);
		expect((await h.service.get("linked"))?.projectDir).toBe(linked);
		expect(await h.service.directoryFolder("linked")).toBe(real);
	});

	test("a folder whose real path now leaves the roots is INVALID", async () => {
		const dir = join(h.dirs.base, "owner-apps", "moved");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await createDirectory("moved", dir);
		expect(await h.service.directoryFolder("moved")).toBe(dir);
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "neo-moved-")));
		try {
			rmSync(join(h.dirs.base, "owner-apps"), { recursive: true });
			mkdirSync(join(outside, "moved"));
			symlinkSync(outside, join(h.dirs.base, "owner-apps"));
			await expect(h.service.directoryFolder("moved")).rejects.toMatchObject({
				code: "INVALID",
				message:
					"The folder of the stack moved was moved or replaced by a link that leads elsewhere",
			});
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("an inline stack has no directory folder", async () => {
		await h.service.create(inlineInput("plain"));
		await expect(h.service.directoryFolder("plain")).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});

describe("compose text", () => {
	test("composeSave with a stale base is CONFLICT; the right base saves and moves the hash", async () => {
		await h.service.create(inlineInput("edit"));
		const first = await h.service.composeGet("edit");
		expect(first.readOnly).toBe(false);
		expect(first.sha256).toBe(sha256Hex(SIMPLE_COMPOSE));
		const text = `${SIMPLE_COMPOSE}# more\n`;
		const saved = await h.service.composeSave({
			name: "edit",
			text,
			baseSha256: first.sha256,
		});
		expect(saved.sha256).toBe(sha256Hex(text));
		expect(
			readFileSync(join(h.dirs.projects, "edit", "compose.yaml"), "utf8"),
		).toBe(text);
		await expect(
			h.service.composeSave({
				name: "edit",
				text: "services: {}",
				baseSha256: first.sha256,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("an invalid draft is saved (the editor shows the issues)", async () => {
		await h.service.create(inlineInput("draft"));
		const { sha256 } = await h.service.composeGet("draft");
		await h.service.composeSave({
			name: "draft",
			text: "services: [",
			baseSha256: sha256,
		});
		expect((await h.service.composeGet("draft")).text).toBe("services: [");
	});

	test("a directory stack's compose file is read only in the panel", async () => {
		const dir = join(h.dirs.base, "ro");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("ro", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		const got = await h.service.composeGet("ro");
		expect(got.readOnly).toBe(true);
		expect(got.text).toBe(SIMPLE_COMPOSE);
		await expect(
			h.service.composeSave({ name: "ro", text: "x", baseSha256: got.sha256 }),
		).rejects.toThrow(/edit the file in its directory or repository/);
	});

	test("get of an unknown name is null, the others NOT_FOUND", async () => {
		expect(await h.service.get("nope")).toBeNull();
		await expect(h.service.composeGet("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(h.service.revisions("nope", 5)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("StackService.validate", () => {
	test("a valid text lists its services and is ok", async () => {
		const check = await h.service.validate({ text: SIMPLE_COMPOSE });
		expect(check.ok).toBe(true);
		expect(check.services.map((s) => s.name)).toEqual(["web"]);
	});

	test("broken YAML is a syntax error with its line, not a throw", async () => {
		const check = await h.service.validate({ text: "services:\n  web: [\n" });
		expect(check.ok).toBe(false);
		expect(check.issues[0]).toMatchObject({
			severity: "error",
			code: "syntax",
		});
	});

	test("a privileged service is a risk, not an error", async () => {
		const check = await h.service.validate({
			text: "services:\n  a:\n    image: busybox:1.36\n    privileged: true\n",
		});
		expect(check.ok).toBe(true);
		expect(check.risks).toEqual(["privileged"]);
	});

	test("a bind of /var/lib/neo is refused even though the file is valid", async () => {
		const check = await h.service.validate({
			text: "services:\n  a:\n    image: busybox:1.36\n    volumes:\n      - /var/lib/neo:/x\n",
		});
		expect(check.ok).toBe(false);
		expect(check.issues.map((i) => i.code)).toContain("refused-path");
	});

	test("a missing required variable is reported as a variable error, with the variables still listed", async () => {
		const check = await h.service.validate({
			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
			text: "services:\n  a:\n    image: busybox:1.36\n    environment:\n      P: ${PW:?set a password}\n",
		});
		expect(check.ok).toBe(false);
		expect(check.issues[0]?.code).toBe("variable");
		expect(check.variables).toEqual([
			{ name: "PW", hasDefault: false, required: true, usedBy: ["a"] },
		]);
	});

	test("the private folder is gone afterwards", async () => {
		await h.service.validate({ text: SIMPLE_COMPOSE });
		const { readdirSync } = await import("node:fs");
		expect(existsSync(h.dirs.tmp) ? readdirSync(h.dirs.tmp) : []).toEqual([]);
	});

	test("a new stack's relative bind is judged under the folder it will get", async () => {
		const check = await h.service.validate({
			name: "fresh",
			text: "services:\n  a:\n    image: busybox:1.36\n    volumes:\n      - ./data:/data\n",
		});
		expect(check.ok).toBe(true);
		expect(check.services[0]?.mounts[0]?.source).toBe(
			join(h.dirs.projects, "fresh", "data"),
		);
	});
});

describe("state and seed", () => {
	test("state is crashloop for the seeded tracker", async () => {
		seedMockStacks(h.service);
		const tracker = (await h.service.list()).find((s) => s.name === "tracker");
		expect(tracker).toMatchObject({
			state: "crashloop",
			source: "git",
			gitBranch: "main",
		});
		const jellyfin = (await h.service.list()).find(
			(s) => s.name === "jellyfin",
		);
		expect(jellyfin?.state).toBe("running");
		expect(jellyfin?.containers.total).toBeGreaterThan(0);
	});

	test("the seed runs once and keeps an existing table alone", async () => {
		expect(seedMockStacks(h.service)).toBe(true);
		expect(seedMockStacks(h.service)).toBe(false);
		expect((await h.service.list()).map((s) => s.name)).toEqual([
			"immich",
			"jellyfin",
			"nextcloud",
			"tracker",
			"vaultwarden",
		]);
	});

	test("revisions are listed newest first and a revision's compose text is returned", async () => {
		seedMockStacks(h.service);
		const revisions = await h.service.revisions("jellyfin", 10);
		expect(revisions.map((r) => r.rev)).toEqual([3, 2, 1]);
		expect((await h.service.revisionCompose("jellyfin", 1)).text).toContain(
			"jellyfin/jellyfin",
		);
		await expect(
			h.service.revisionCompose("jellyfin", 99),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("get carries the folder layout and the exact command line", async () => {
		await h.service.create(inlineInput("lay"));
		const d = await h.service.get("lay");
		expect(d?.projectDir).toBe(join(h.dirs.projects, "lay"));
		expect(d?.neoDir.startsWith(h.dirs.state)).toBe(true);
		expect(d?.commandLine).toContain("'docker' 'compose'");
		expect(d?.commandLine).toContain("'--project-name' 'lay'");
		expect(d?.commandLine).toContain("override.yaml");
		expect(d?.composeDirty).toBe(true);
	});
});

describe("StackService.delete", () => {
	test("needs the name typed", async () => {
		await h.service.create(inlineInput("gone"));
		await expect(
			h.service.delete({
				name: "gone",
				confirm: "gon",
				removeVolumes: false,
				removeProjectDir: false,
				opId: opId(),
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the job ends, then the rows go; the project folder stays unless asked", async () => {
		await h.service.create(inlineInput("gone"));
		const removed: string[] = [];
		h.service.events.on("change", (e) => {
			if (e.kind === "remove") removed.push(e.name);
		});
		const { jobId } = await h.service.delete({
			name: "gone",
			confirm: "gone",
			removeVolumes: false,
			removeProjectDir: false,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(() => removed.includes("gone"), "stack removed");
		expect(await h.service.list()).toEqual([]);
		expect(existsSync(join(h.dirs.projects, "gone", "compose.yaml"))).toBe(
			true,
		);
	});

	test("removeProjectDir removes an inline stack's folder", async () => {
		await h.service.create(inlineInput("gone2"));
		const { jobId } = await h.service.delete({
			name: "gone2",
			confirm: "gone2",
			removeVolumes: false,
			removeProjectDir: true,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(
			async () => (await h.service.list()).length === 0,
			"rows gone",
		);
		expect(existsSync(join(h.dirs.projects, "gone2"))).toBe(false);
	});

	test("a directory source's folder is never removed", async () => {
		const dir = join(h.dirs.base, "keepme");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("keepme", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		const { jobId } = await h.service.delete({
			name: "keepme",
			confirm: "keepme",
			removeVolumes: false,
			removeProjectDir: true,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(
			async () => (await h.service.list()).length === 0,
			"rows gone",
		);
		expect(existsSync(join(dir, "compose.yaml"))).toBe(true);
	});

	test("a directory stack whose folder is neod's own (/srv/stacks/<name>, a detached stack) can have its folder removed on request, and says so", async () => {
		const own = join(h.dirs.projects, "own");
		mkdirSync(own, { recursive: true });
		writeFileSync(join(own, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("own", {
				source: { kind: "directory", path: own, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		const foreign = join(h.dirs.base, "foreign");
		mkdirSync(foreign, { recursive: true });
		writeFileSync(join(foreign, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("foreign", {
				source: {
					kind: "directory",
					path: foreign,
					composeFile: "compose.yaml",
				},
				compose: undefined,
			}),
		);
		await h.service.create(inlineInput("plain-inline"));
		const flags = Object.fromEntries(
			(await h.service.list()).map((s) => [s.name, s.ownFolder]),
		);
		expect(flags).toEqual({ own: true, foreign: false, "plain-inline": true });
		expect((await h.service.get("own"))?.ownFolder).toBe(true);

		const { jobId } = await h.service.delete({
			name: "own",
			confirm: "own",
			removeVolumes: false,
			removeProjectDir: true,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(
			async () => (await h.service.list()).every((s) => s.name !== "own"),
			"own gone",
		);
		expect(existsSync(own)).toBe(false);

		// the same request for a folder that is not neo's own still keeps it
		const again = await h.service.delete({
			name: "foreign",
			confirm: "foreign",
			removeVolumes: false,
			removeProjectDir: true,
			opId: opId(),
		});
		await h.jobs.ended(again.jobId);
		await waitFor(
			async () => (await h.service.list()).every((s) => s.name !== "foreign"),
			"foreign gone",
		);
		expect(existsSync(join(foreign, "compose.yaml"))).toBe(true);
	});

	test("deleting takes the stack's containers down", async () => {
		seedMockStacks(h.service);
		expect(
			(await h.host.docker.containers({ project: "vaultwarden", all: true }))
				.length,
		).toBeGreaterThan(0);
		const { jobId } = await h.service.delete({
			name: "vaultwarden",
			confirm: "vaultwarden",
			removeVolumes: false,
			removeProjectDir: false,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		expect(
			await h.host.docker.containers({ project: "vaultwarden", all: true }),
		).toEqual([]);
	});

	test("hooks run after the rows are gone", async () => {
		await h.service.create(inlineInput("hooked"));
		const seen: string[] = [];
		h.service.onDeleted((row) => {
			seen.push(row.name);
		});
		const { jobId } = await h.service.delete({
			name: "hooked",
			confirm: "hooked",
			removeVolumes: false,
			removeProjectDir: false,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(() => seen.length === 1, "hook");
		expect(h.service.store.byName("hooked")).toBeNull();
	});
});

describe("stack files (status, diff, restore plan)", () => {
	const WITH_DATA = `${SIMPLE_COMPOSE}    volumes:\n      - ./data:/data\n`;
	const dirOf = (name: string) => join(h.dirs.projects, name);
	const put = (name: string, path: string, content = "x") => {
		const full = join(dirOf(name), path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	};
	async function deploy(name: string) {
		const result = await h.service.deploy({
			name,
			opId: opId(),
			acknowledge: [],
		});
		await h.jobs.ended(result.jobId);
		await waitFor(
			() => !h.service.busyByName().has(name),
			"the stack to be idle",
		);
		return result;
	}

	test("revisions carry the files fields", async () => {
		await h.service.create(inlineInput("rev"));
		put("rev", "app.txt", "hello");
		await deploy("rev");
		put("rev", "app.txt", "hello again");
		await deploy("rev");
		const revisions = await h.service.revisions("rev", 10);
		expect(
			revisions.map((r) => [r.rev, r.filesVersioned, r.filesNote]),
		).toEqual([
			[2, true, null],
			[1, true, null],
		]);
		expect(revisions[0]?.filesChanged).toEqual({
			entries: [{ path: "app.txt", change: "M", bytes: 11 }],
			total: 1,
		});
		// the commit id stays on the server
		expect(JSON.stringify(revisions)).not.toMatch(/\b[0-9a-f]{40}\b/);
	});

	test("a revision whose files were not versioned says why", async () => {
		await h.service.create(inlineInput("why"));
		await deploy("why");
		const row = h.service.store.byName("why");
		h.service.store.updateRevision(row?.id as string, 1, {
			filesCommit: null,
			filesChanged: null,
			filesNote: "the files are 60 MB (the limit is 50 MB)",
		});
		expect((await h.service.revisions("why", 5))[0]).toMatchObject({
			filesVersioned: false,
			filesChanged: null,
			filesNote: "the files are 60 MB (the limit is 50 MB)",
		});
	});

	test("filesStatus is clean after a deploy, changed after an edit, and ignores live data", async () => {
		await h.service.create(inlineInput("st", { compose: WITH_DATA }));
		put("st", "app.txt", "one");
		put("st", "data/db.bin", "live");
		await deploy("st");
		expect(await h.service.filesStatus("st")).toEqual({
			state: "clean",
			deployedRev: 1,
			changed: 0,
			paths: [],
			note: null,
		});
		put("st", "data/db.bin", "live, written by the container");
		put("st", "data/more.bin", "new live file");
		expect((await h.service.filesStatus("st")).state).toBe("clean");
		put("st", "app.txt", "two");
		put("st", "added.txt", "new");
		expect(await h.service.filesStatus("st")).toEqual({
			state: "changed",
			deployedRev: 1,
			changed: 2,
			paths: ["added.txt", "app.txt"],
			note: null,
		});
	});

	test("filesStatus is none before the first deploy, for a directory stack, and without a snapshot (with the note)", async () => {
		await h.service.create(inlineInput("never"));
		expect(await h.service.filesStatus("never")).toMatchObject({
			state: "none",
			deployedRev: null,
		});
		const dir = join(h.dirs.base, "dirstack");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("dirstack", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		await deploy("dirstack");
		expect(await h.service.filesStatus("dirstack")).toMatchObject({
			state: "none",
			deployedRev: 1,
		});
		await h.service.create(inlineInput("big"));
		await deploy("big");
		const row = h.service.store.byName("big");
		h.service.store.updateRevision(row?.id as string, 1, {
			filesCommit: null,
			filesNote: "too large",
		});
		expect(await h.service.filesStatus("big")).toMatchObject({
			state: "none",
			note: "too large",
		});
		await expect(h.service.filesStatus("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("filesDiff gives the text of a changed file and refuses what is not in the change list", async () => {
		await h.service.create(inlineInput("df"));
		put("df", "app.txt", "line one\n");
		put("df", "same.txt", "same");
		await deploy("df");
		put("df", "app.txt", "line one\nline two\n");
		await deploy("df");
		expect(
			await h.service.filesDiff({ name: "df", rev: 2, path: "app.txt" }),
		).toEqual({
			path: "app.txt",
			change: "M",
			binary: false,
			before: { bytes: 9, text: "line one\n" },
			after: { bytes: 18, text: "line one\nline two\n" },
		});
		expect(
			await h.service.filesDiff({ name: "df", rev: 1, path: "same.txt" }),
		).toMatchObject({
			change: "A",
			before: null,
		});
		for (const input of [
			{ name: "df", rev: 2, path: "same.txt" },
			{ name: "df", rev: 2, path: "nowhere.txt" },
			{ name: "df", rev: 9, path: "app.txt" },
			{ name: "nope", rev: 1, path: "app.txt" },
		]) {
			await expect(h.service.filesDiff(input)).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		}
	});

	test("filesRestorePlan lists what a rollback would replace, create and delete", async () => {
		await h.service.create(inlineInput("plan", { compose: WITH_DATA }));
		put("plan", "app.txt", "one");
		put("plan", "gone.txt", "will be deleted");
		put("plan", "data/live.db", "live");
		await deploy("plan");
		put("plan", "app.txt", "two");
		rmSync(join(dirOf("plan"), "gone.txt"));
		put("plan", "added.txt", "added");
		put("plan", "data/live.db", "live later");
		await deploy("plan");
		expect(await h.service.filesRestorePlan({ name: "plan", rev: 1 })).toEqual({
			versioned: true,
			note: null,
			replace: ["app.txt"],
			create: ["gone.txt"],
			delete: ["added.txt"],
			total: 3,
		});
	});

	test("filesRestorePlan says not versioned for a revision without a snapshot and for a directory stack", async () => {
		await h.service.create(inlineInput("old"));
		await deploy("old");
		const row = h.service.store.byName("old");
		h.service.store.updateRevision(row?.id as string, 1, { filesCommit: null });
		expect(await h.service.filesRestorePlan({ name: "old", rev: 1 })).toEqual({
			versioned: false,
			note: "Files are left as they are: r1 has no file snapshot",
			replace: [],
			create: [],
			delete: [],
			total: 0,
		});
		const dir = join(h.dirs.base, "dirstack2");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("dirstack2", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		await deploy("dirstack2");
		expect(
			await h.service.filesRestorePlan({ name: "dirstack2", rev: 1 }),
		).toMatchObject({
			versioned: false,
			note: "Files are not versioned for this kind of stack",
		});
		await expect(
			h.service.filesRestorePlan({ name: "old", rev: 9 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("rows of an older neod that spell a password", () => {
	const OLD = 'volume_mount|(project)|a:{"o":"password=Zq7","type":"cifs"}';

	test("are rewritten in the database when neod starts, once and for good", async () => {
		await h.service.create(inlineInput("old"));
		const id = h.service.store.byName("old")?.id as string;
		h.db
			.update(stack)
			.set({
				approval: {
					commit: null,
					risks: ["volume_mount"],
					details: [OLD],
					allowed: [OLD],
					token: "t1",
					at: 1,
				},
			})
			.where(eq(stack.id, id))
			.run();
		h.db
			.insert(stackRevision)
			.values({
				stackId: id,
				rev: 1,
				at: 1,
				trigger: "manual",
				composeText: SIMPLE_COMPOSE,
				composeSha256: sha256Hex(SIMPLE_COMPOSE),
				envPlain: {},
				secretKeys: [],
				images: [],
				risks: [OLD],
				lanAccess: false,
				result: "succeeded",
			})
			.run();
		h.db
			.insert(job)
			.values({
				id: "job-old",
				kind: "stack.deploy",
				state: "succeeded",
				createdAt: 1,
				updatedAt: 1,
				target: "old",
				result: { rev: 1, riskKeys: [OLD] },
			})
			.run();
		const stored = () =>
			JSON.stringify([
				h.db.select().from(stack).all(),
				h.db.select().from(stackRevision).all(),
				h.db.select().from(job).all(),
			]);

		await h.service.start();
		expect(stored()).not.toContain("Zq7");
		const once = stored();
		// the token was a hash over the spelled keys: the revision is looked at again
		expect(h.service.store.byName("old")?.approval?.token).toBe("review-again");

		h.service.store.scrubStoredKeys();
		expect(stored()).toBe(once);
	});
});
