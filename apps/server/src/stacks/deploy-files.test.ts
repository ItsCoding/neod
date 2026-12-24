import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { STACK_FILES } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { audit, stackMount } from "../db/schema.js";
import { StackFiles } from "./files-snapshot.js";
import { noteRollback } from "./rollback-files.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

// The deploy job's snapshot of a stack's files (step "Snapshot files") and the restore of a rollback.

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

const WITH_DATA = `${SIMPLE_COMPOSE}    volumes:\n      - ./data:/data\n`;

async function make(name: string, compose = SIMPLE_COMPOSE): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose }));
	return h.service.store.byName(name) as StackRow;
}
const dirOf = (row: StackRow) => h.service.layoutOf(row).projectDir;
const put = (row: StackRow, path: string, content = "x") => {
	const full = join(dirOf(row), path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
};
const text = (row: StackRow, path: string) =>
	readFileSync(join(dirOf(row), path), "utf8");
const jobLog = (jobId: string): string[] =>
	readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8").split("\n");
const revision = (row: StackRow, rev: number) =>
	h.service.store.revision(row.id, rev);
/** The refs of the stack's snapshot repository, with the real git. */
const refsOf = (row: StackRow): string[] =>
	execFileSync("git", ["for-each-ref", "--format=%(refname)"], {
		env: {
			PATH: process.env.PATH ?? "",
			GIT_DIR: join(h.dirs.state, row.id, "files.git"),
		},
		encoding: "utf8",
	})
		.trim()
		.split("\n")
		.sort();
const auditRows = () =>
	h.db
		.select()
		.from(audit)
		.all()
		.filter((r) => r.action.startsWith("stack.rollback.files"));

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}
async function deploy(name: string) {
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await over(result.jobId);
	return result;
}
async function rollback(name: string, rev: number) {
	const result = await h.service.rollback({ name, rev, opId: opId() });
	await over(result.jobId);
	return result;
}

describe("the step Snapshot files", () => {
	test("the job has eight steps, the new one after the pull", async () => {
		await make("steps");
		const { jobId } = await deploy("steps");
		expect(h.jobs.get(jobId)?.steps.map((s) => s.label)).toEqual([
			"Prepare source",
			"Validate",
			"Write files",
			"Pull images",
			"Snapshot files",
			"Build",
			"Start",
			"Verify",
		]);
	});

	test("an inline stack with a file gets a commit and a change list on its revision", async () => {
		const row = await make("app");
		put(row, "app.txt", "hello");
		put(row, ".env", "A=1");
		const { jobId } = await deploy("app");
		const r1 = revision(row, 1);
		expect(r1?.filesCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(r1?.filesChanged).toEqual({
			entries: [{ path: "app.txt", change: "A", bytes: 5 }],
			total: 1,
		});
		expect(r1?.filesNote).toBeNull();
		expect(jobLog(jobId)).toContain("Stack files: 1 changed");
		expect(existsSync(join(h.dirs.state, row.id, "files.git", "HEAD"))).toBe(
			true,
		);
	});

	test("a second deploy after an edit lists the edit against the first", async () => {
		const row = await make("edit");
		put(row, "app.txt", "one");
		await deploy("edit");
		put(row, "app.txt", "two!");
		await deploy("edit");
		expect(revision(row, 2)?.filesChanged).toEqual({
			entries: [{ path: "app.txt", change: "M", bytes: 4 }],
			total: 1,
		});
		expect(revision(row, 2)?.filesCommit).not.toBe(
			revision(row, 1)?.filesCommit,
		);
	});

	test("a bind-mounted folder inside the project is live data and not in the commit", async () => {
		const row = await make("live", WITH_DATA);
		put(row, "app.txt", "code");
		put(row, "data/db.bin", "live data");
		await deploy("live");
		expect(revision(row, 1)?.filesChanged?.entries.map((e) => e.path)).toEqual([
			"app.txt",
		]);
	});

	test("a bind mount added in the panel is live data too", async () => {
		const row = await make("panelbind");
		put(row, "app.txt", "code");
		put(row, "media/film.mkv", "big");
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/media",
				kind: "bind",
				source: join(dirOf(row), "media"),
				readOnly: false,
			})
			.run();
		await h.service
			.deploy({
				name: "panelbind",
				opId: opId(),
				acknowledge: ["bind_outside_roots"],
			})
			.then((r) => over(r.jobId));
		expect(revision(row, 1)?.filesChanged?.entries.map((e) => e.path)).toEqual([
			"app.txt",
		]);
	});

	test("files over the cap are not versioned: the deploy succeeds, the revision has the reason", async () => {
		const small = stackHarness({ jobDeps: { filesMaxBytes: 10 } });
		try {
			await small.service.create(inlineInput("big"));
			const row = small.service.store.byName("big") as StackRow;
			writeFileSync(
				join(small.service.layoutOf(row).projectDir, "big.bin"),
				Buffer.alloc(20),
			);
			const result = await small.service.deploy({
				name: "big",
				opId: opId(),
				acknowledge: [],
			});
			await small.jobs.ended(result.jobId);
			const r1 = small.service.store.revision(row.id, 1);
			expect(r1).toMatchObject({
				result: "succeeded",
				filesCommit: null,
				filesChanged: null,
				filesNote: "the files are at least 20 bytes (the limit is 10 bytes)",
			});
			expect(
				readFileSync(join(small.dirs.jobs, result.jobId, "log"), "utf8"),
			).toContain(
				"Stack files not versioned: the files are at least 20 bytes (the limit is 10 bytes)",
			);
		} finally {
			await small.close();
		}
	});

	test("a snapshot that fails in git never fails the deploy", async () => {
		const broken = stackHarness({
			jobDeps: {
				files: new StackFiles({
					stateRoot: "/nonexistent/state",
					clock: () => 1_800_000_000_000,
				}),
			},
		});
		try {
			await broken.service.create(inlineInput("gitless"));
			const row = broken.service.store.byName("gitless") as StackRow;
			writeFileSync(
				join(broken.service.layoutOf(row).projectDir, "a.txt"),
				"x",
			);
			const result = await broken.service.deploy({
				name: "gitless",
				opId: opId(),
				acknowledge: [],
			});
			await broken.jobs.ended(result.jobId);
			const r1 = broken.service.store.revision(row.id, 1);
			expect(r1?.result).toBe("succeeded");
			expect(r1?.filesCommit).toBeNull();
			expect(r1?.filesNote).not.toBeNull();
		} finally {
			await broken.close();
		}
	});

	test("a symlink is logged as not versioned", async () => {
		const row = await make("links");
		put(row, "a.txt", "x");
		symlinkSync("a.txt", join(dirOf(row), "alias"));
		const { jobId } = await deploy("links");
		expect(jobLog(jobId)).toContain("Not versioned (symlink): alias");
		expect(revision(row, 1)?.filesChanged?.entries.map((e) => e.path)).toEqual([
			"a.txt",
		]);
	});

	test("a directory stack is not versioned and the step says so", async () => {
		const dir = join(h.dirs.base, "plain-dir");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		writeFileSync(join(dir, "a.txt"), "x");
		await h.service.create(
			inlineInput("dirstack", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		const row = h.service.store.byName("dirstack") as StackRow;
		const { jobId } = await deploy("dirstack");
		expect(revision(row, 1)).toMatchObject({
			result: "succeeded",
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		expect(jobLog(jobId)).toContain(
			"Files are not versioned for this kind of stack",
		);
		expect(existsSync(join(h.dirs.state, row.id, "files.git"))).toBe(false);
	});

	test("the refs of revisions the store no longer has are dropped at the next snapshot", async () => {
		const row = await make("prune");
		put(row, "a.txt", "one");
		await deploy("prune");
		put(row, "a.txt", "two");
		await deploy("prune");
		h.db.$client
			.prepare("delete from stack_revision where stack_id = ? and rev = 1")
			.run(row.id);
		put(row, "a.txt", "three");
		await deploy("prune");
		expect(refsOf(row)).toEqual(["refs/neo/r2", "refs/neo/r3"]);
	});
});

describe("a rollback restores the files", () => {
	async function twoRevisions(name: string, compose = WITH_DATA) {
		const row = await make(name, compose);
		put(row, "app.txt", "version one");
		put(row, "keep.txt", "unchanged");
		put(row, "data/live.db", "live at r1");
		await deploy(name);
		put(row, "app.txt", "version two, longer");
		put(row, "added-later.txt", "only in r2");
		put(row, "data/live.db", "live at r2");
		await deploy(name);
		return row;
	}

	test("rollback to r1 puts app.txt back, deletes what was added, keeps live data and saves a pre-rollback ref", async () => {
		const row = await twoRevisions("back");
		h.now.value += 5000;
		const back = await rollback("back", 1);
		expect(revision(row, back.rev)).toMatchObject({
			trigger: "rollback",
			result: "succeeded",
		});
		expect(text(row, "app.txt")).toBe("version one");
		expect(text(row, "keep.txt")).toBe("unchanged");
		expect(existsSync(join(dirOf(row), "added-later.txt"))).toBe(false);
		expect(text(row, "data/live.db")).toBe("live at r2");
		const log = jobLog(
			h.service.store.revision(row.id, back.rev)?.jobId as string,
		);
		expect(log).toContain("Restored 1 files, deleted 1");
		expect(refsOf(row)).toContain(`refs/neo/pre-rollback/${h.now.value}`);
		// the new revision has its own snapshot: the folder is what r1 had
		expect(
			revision(row, back.rev)?.filesChanged?.entries.map((e) => e.path),
		).toEqual(["added-later.txt", "app.txt"]);
	});

	// I-8: until the old revision runs, the folder only borrows its files.
	describe("that does not get its containers running", () => {
		const R2 = `${WITH_DATA}# r2\n`;
		async function twoModels(name: string) {
			const row = await twoRevisions(name);
			const current = await h.service.composeGet(name);
			await h.service.composeSave({
				name,
				text: R2,
				baseSha256: current.sha256,
			});
			await deploy(name);
			return row;
		}
		const asBefore = (row: StackRow) => {
			expect(text(row, "app.txt")).toBe("version two, longer");
			expect(text(row, "added-later.txt")).toBe("only in r2");
			expect(text(row, "compose.yaml")).toBe(R2);
		};

		/** A folder where the restore took a file away: the file cannot come back. */
		const inTheWay = (row: StackRow) =>
			put(row, "added-later.txt/x", "in the way");
		const link = (row: StackRow) => {
			const target = join(h.dirs.base, "elsewhere.txt");
			writeFileSync(target, "not of this stack");
			rmSync(join(dirOf(row), "compose.yaml"));
			symlinkSync(target, join(dirOf(row), "compose.yaml"));
		};
		const pipe = (row: StackRow) => {
			rmSync(join(dirOf(row), "compose.yaml"));
			execFileSync("mkfifo", [join(dirOf(row), "compose.yaml")]);
		};

		test.each([
			["a link", link],
			["a pipe", pipe],
		])("puts back no compose.yaml that was %s", async (_what, replace) => {
			const row = await twoModels("notplain");
			replace(row);
			h.host.docker.compose.up = async () => {
				throw new Error("no");
			};
			const back = await rollback("notplain", 1);
			expect(revision(row, back.rev)?.result).toBe("failed");
			expect(lstatSync(join(dirOf(row), "compose.yaml")).isFile()).toBe(true);
			expect(text(row, "compose.yaml")).toBe(WITH_DATA);
			expect(text(row, "app.txt")).toBe("version two, longer");
			expect(jobLog(revision(row, back.rev)?.jobId as string)).toContain(
				"compose.yaml in the stack's folder is not a plain file: the rollback replaces it and cannot put it back",
			);
		});

		test.each([
			["a link", link],
			["a pipe", pipe],
		])(
			"leaves %s that took the place of compose.yaml meanwhile",
			async (_what, replace) => {
				const row = await twoModels("swapped");
				h.host.docker.compose.up = async () => {
					replace(row);
					throw new Error("no");
				};
				await rollback("swapped", 1);
				expect(lstatSync(join(dirOf(row), "compose.yaml")).isFile()).toBe(
					false,
				);
				expect(text(row, "app.txt")).toBe("version two, longer");
			},
		);

		test("says on the revision that the files could not be put back, and tries again at the next deploy", async () => {
			const row = await twoModels("stuck");
			const up = h.host.docker.compose.up;
			h.host.docker.compose.up = async () => {
				inTheWay(row);
				throw new Error("a service did not become healthy");
			};
			const back = await rollback("stuck", 1);
			const note = revision(row, back.rev)?.note;
			expect(note).toContain("did not become healthy");
			expect(note).toContain("could not be put back");
			expect(h.jobs.get(back.jobId)?.message).toContain(
				"could not be put back",
			);
			// once, however often it is tried
			await restarted();
			expect(revision(row, back.rev)?.note).toBe(note);
			rmSync(join(dirOf(row), "added-later.txt"), { recursive: true });
			h.host.docker.compose.up = up;
			await deploy("stuck");
			asBefore(row);
		});
		test("leaves the files and compose.yaml as they were when the start fails", async () => {
			const row = await twoModels("undone");
			h.host.docker.compose.up = async () => {
				throw new Error("a service did not become healthy");
			};
			const back = await rollback("undone", 1);
			expect(revision(row, back.rev)?.result).toBe("failed");
			asBefore(row);
			expect(jobLog(revision(row, back.rev)?.jobId as string)).toContain(
				"The files in the stack's folder are put back as they were",
			);
		});

		test("keeps what the owner changed in the meantime", async () => {
			const row = await twoModels("edited");
			h.host.docker.compose.up = async () => {
				put(row, "app.txt", "the owner's");
				put(row, "compose.yaml", "services: {} # the owner's\n");
				throw new Error("no");
			};
			await rollback("edited", 1);
			expect(text(row, "app.txt")).toBe("the owner's");
			expect(text(row, "compose.yaml")).toBe("services: {} # the owner's\n");
			expect(text(row, "added-later.txt")).toBe("only in r2");
		});

		test("keeps the old files when containers were already made from them", async () => {
			const row = await twoModels("made");
			const docker = h.host.docker;
			const real = docker.containers.bind(docker);
			docker.compose.up = async () => {
				docker.containers = async (o) => {
					const all = await real(o);
					return [
						...all,
						{ ...(all[0] as never as object), id: "new" } as never,
					];
				};
				throw new Error("no");
			};
			await rollback("made", 1);
			expect(text(row, "app.txt")).toBe("version one");
		});

		test("puts them back when its job was killed", async () => {
			await h.close();
			h = stackHarness({ runner: { delayMs: 0 } });
			await h.jobs.startup();
			const row = await twoModels("killed");
			h.host.docker.compose.up = () => new Promise<void>(() => {});
			const back = await h.service.rollback({
				name: "killed",
				rev: 1,
				opId: opId(),
			});
			await waitFor(
				() => text(row, "app.txt") === "version one",
				"the restore",
			);
			(h.runner as unknown as { kill(id: string): void }).kill(back.jobId);
			await over(back.jobId);
			await waitFor(
				() => text(row, "app.txt") === "version two, longer",
				"the files to be put back",
			);
			asBefore(row);
		});

		test("keeps them when its job was killed after containers were made", async () => {
			await h.close();
			h = stackHarness({ runner: { delayMs: 0 } });
			await h.jobs.startup();
			const row = await twoModels("late");
			const docker = h.host.docker;
			const real = docker.containers.bind(docker);
			let waiting = false;
			docker.compose.up = () => {
				docker.containers = async (o) => {
					const all = await real(o);
					return [...all, { ...(all[0] as object), id: "new" } as never];
				};
				waiting = true;
				return new Promise<void>(() => {});
			};
			const back = await h.service.rollback({
				name: "late",
				rev: 1,
				opId: opId(),
			});
			await waitFor(() => waiting, "the containers");
			(h.runner as unknown as { kill(id: string): void }).kill(back.jobId);
			await over(back.jobId);
			await waitFor(
				() => !existsSync(join(h.dirs.state, row.id, "rollback.json")),
				"the note to go",
			);
			expect(text(row, "app.txt")).toBe("version one");
			expect(text(row, "compose.yaml")).toBe(WITH_DATA);
		});

		test("says on the revision what neod could not put back when it started again", async () => {
			const row = await twoModels("late");
			h.host.docker.compose.up = async () => {
				throw new Error("no");
			};
			const back = await rollback("late", 1);
			(
				await noteRollback({
					layout: h.service.layoutOf(row),
					name: "late",
					docker: h.host.docker,
					rev: back.rev,
					composeText: WITH_DATA,
					log: () => {},
				})
			)({ before: "0".repeat(40), after: "1".repeat(40) });
			askDocker(row);
			await restarted();
			await waitFor(
				() => /^no; .*could not be put back/.test(noteOf(row, back.rev)),
				"the sentence",
			);
		});

		test("puts them back when neod starts again", async () => {
			const row = await twoModels("restart");
			const layout = h.service.layoutOf(row);
			const target = revision(row, 1)?.filesCommit as string;
			const noteFiles = await noteRollback({
				layout,
				name: "restart",
				docker: h.host.docker,
				rev: 4,
				composeText: WITH_DATA,
				log: () => {},
			});
			await h.service.files.restore(
				{
					id: row.id,
					dir: layout.projectDir,
					rev: 1,
					targetCommit: target,
					currentExclude: ["data"],
				},
				(before) => noteFiles({ before, after: target }),
			);
			put(row, "compose.yaml", WITH_DATA);
			expect(text(row, "app.txt")).toBe("version one");
			await restarted();
			await filesBack(row);
			asBefore(row);
			expect(text(row, "data/live.db")).toBe("live at r2");
		});

		/** Lets the server's own try, after a job that ended, come to its end. */
		const serverDone = () => new Promise((r) => setTimeout(r, 500));
		/** What app.ts does when neod starts. */
		async function restarted() {
			await h.service.start();
			await h.service.settleDeploys();
		}
		const filesBack = (row: StackRow) =>
			waitFor(
				() => text(row, "app.txt") === "version two, longer",
				"the files to be put back",
			);
		const noteOf = (row: StackRow, rev: number) =>
			revision(row, rev)?.note ?? "";
		/** The note says Compose was about to make containers: only Docker can say whether it did. */
		const askDocker = (row: StackRow) => {
			const file = join(h.service.layoutOf(row).neoDir, "rollback.json");
			const note = JSON.parse(readFileSync(file, "utf8"));
			writeFileSync(file, JSON.stringify({ ...note, up: true }));
		};
		/** A rollback that was cut off: its files are in the folder and its note is open. */
		async function cutOff(row: StackRow) {
			const layout = h.service.layoutOf(row);
			const target = revision(row, 1)?.filesCommit as string;
			const noteFiles = await noteRollback({
				layout,
				name: row.name,
				docker: h.host.docker,
				rev: 4,
				composeText: WITH_DATA,
				log: () => {},
			});
			await h.service.files.restore(
				{
					id: row.id,
					dir: layout.projectDir,
					rev: 1,
					targetCommit: target,
					currentExclude: ["data"],
				},
				(before) => noteFiles({ before, after: target }),
			);
			put(row, "compose.yaml", WITH_DATA);
		}

		test("says it also on a rollback that neod's start itself settles", async () => {
			const row = await twoModels("unsettled");
			h.host.docker.compose.up = async () => {
				inTheWay(row);
				throw new Error("no");
			};
			const back = await rollback("unsettled", 1);
			await serverDone();
			// as after a power cut: the job is gone without a word, the revision was never settled
			h.service.store.updateRevision(row.id, back.rev, {
				result: "running",
				note: null,
				jobId: "00000000-0000-4000-8000-000000000000",
			});
			await restarted();
			await waitFor(
				() => noteOf(row, back.rev).includes("could not be put back"),
				"the sentence",
			);
			expect(revision(row, back.rev)?.result).not.toBe("running");
		});

		test("does not let a Docker that does not answer hold the start, and puts the files back later", async () => {
			await h.close();
			// (long: a start that waited for the put-back would take that long)
			h = stackHarness({ dockerWaitMs: 5000, rollbackRetryMs: 100 });
			const row = await twoModels("hung");
			await cutOff(row);
			askDocker(row);
			const containers = h.host.docker.containers.bind(h.host.docker);
			h.host.docker.containers = () => new Promise(() => {});
			const started = Date.now();
			await restarted();
			expect(Date.now() - started).toBeLessThan(2000);
			await new Promise((r) => setTimeout(r, 300));
			expect(text(row, "app.txt")).toBe("version one");
			h.host.docker.containers = containers;
			await filesBack(row);
			asBefore(row);
		}, 30_000);

		const noteFile = (row: StackRow) =>
			join(h.service.layoutOf(row).neoDir, "rollback.json");

		test("keeps what it saved for a put-back that is still open, however old that gets", async () => {
			const row = await twoModels("kept");
			h.host.docker.compose.up = async () => {
				inTheWay(row);
				throw new Error("no");
			};
			await rollback("kept", 1);
			const saved = JSON.parse(readFileSync(noteFile(row), "utf8")).files;
			h.now.value += STACK_FILES.PRE_ROLLBACK_KEEP_MS + 1000;
			await deploy("kept");
			expect(await h.service.files.has(row.id, saved.before)).toBe(true);
			expect(await h.service.files.has(row.id, saved.after)).toBe(true);
		}, 30_000);

		test("says that what it saved is gone, puts compose.yaml back and tries no more", async () => {
			const row = await twoModels("lost");
			await cutOff(row);
			const note = JSON.parse(readFileSync(noteFile(row), "utf8"));
			writeFileSync(noteFile(row), JSON.stringify({ ...note, rev: 3 }));
			rmSync(join(h.dirs.state, row.id, "files.git"), {
				recursive: true,
				force: true,
			});
			await h.service.putBackRollback(row);
			expect(existsSync(noteFile(row))).toBe(false);
			expect(text(row, "compose.yaml")).toBe(R2);
			expect(noteOf(row, 3)).toContain("neod no longer holds what was saved");
		}, 30_000);

		test("goes on to no further stack once neod stops", async () => {
			const rows = [await twoModels("stop-a"), await twoModels("stop-b")];
			for (const row of rows) {
				await cutOff(row);
				askDocker(row);
			}
			const containers = h.host.docker.containers.bind(h.host.docker);
			h.host.docker.containers = (o) => {
				h.service.stop();
				return containers(o);
			};
			await h.service.putBackRollbacks();
			expect(
				rows.filter((row) => text(row, "compose.yaml") === R2),
			).toHaveLength(1);
		}, 30_000);

		test("tries a stack that fails for the first time again soon, however long others have failed", async () => {
			await h.close();
			h = stackHarness({ rollbackRetryMs: 20 });
			const rows = [await twoModels("late-a"), await twoModels("late-b")];
			const [first, second] = rows as [StackRow, StackRow];
			await cutOff(first);
			inTheWay(first);
			const timers = vi.spyOn(globalThis, "setTimeout");
			const delays = () => timers.mock.calls.map((call) => call[1]);
			try {
				await h.service.putBackRollback(first);
				await waitFor(() => delays().includes(160), "the delay to grow");
				await cutOff(second);
				inTheWay(second);
				timers.mockClear();
				await h.service.putBackRollback(second);
				expect(delays()).toContain(20);
			} finally {
				timers.mockRestore();
				h.service.stop();
			}
		}, 30_000);

		test("starts no put-back while a deploy of the stack is being started", async () => {
			const row = await twoModels("queued");
			await cutOff(row);
			const started = h.service.requestAutoDeploy("queued", "image-update");
			await h.service.putBackRollback(row);
			expect(text(row, "compose.yaml")).toBe(WITH_DATA);
			await started;
			await over(
				h.jobs.list().find((job) => job.target === "queued")?.id as string,
			);
		}, 30_000);

		test("keeps what was there before the first one when a second rollback fails too", async () => {
			const row = await twoModels("twice");
			h.host.docker.compose.up = async () => {
				inTheWay(row);
				throw new Error("no");
			};
			const first = await rollback("twice", 1);
			expect(noteOf(row, first.rev)).toContain("could not be put back");
			h.host.docker.compose.up = async () => {
				throw new Error("no");
			};
			await rollback("twice", 1);
			asBefore(row);
		});

		test("does not take a `docker compose run` container for one of its own", async () => {
			const row = await twoModels("oneoff");
			const docker = h.host.docker;
			const real = docker.containers.bind(docker);
			docker.compose.up = async () => {
				docker.containers = async (o) => {
					const all = await real(o);
					const first = all[0] as (typeof all)[number];
					const labels = {
						...first.labels,
						"com.docker.compose.oneoff": "True",
					};
					return [...all, { ...first, id: "cron", labels }];
				};
				throw new Error("no");
			};
			await rollback("oneoff", 1);
			asBefore(row);
		});

		test("asks Docker nothing when it fails before the containers are made", async () => {
			const row = await twoModels("early");
			const docker = h.host.docker;
			docker.compose.pull = async () => {
				docker.containers = async () => {
					throw new Error("Docker does not answer");
				};
				throw new Error("the image is gone");
			};
			const back = await rollback("early", 1);
			expect(noteOf(row, back.rev)).toContain("the image is gone");
			asBefore(row);
		});

		test("does not count containers the owner made after the put-back failed", async () => {
			const row = await twoModels("byhand");
			const docker = h.host.docker;
			docker.compose.up = async () => {
				inTheWay(row);
				throw new Error("no");
			};
			await rollback("byhand", 1);
			await serverDone();
			const real = docker.containers.bind(docker);
			docker.containers = async (o) => {
				const all = await real(o);
				return [...all, { ...(all[0] as object), id: "by-hand" } as never];
			};
			rmSync(join(dirOf(row), "added-later.txt"), { recursive: true });
			await restarted();
			await filesBack(row);
			asBefore(row);
		});
	});

	// I-1: live data is protected from every revision that can be running, with or without a snapshot of its own.
	test("a rollback leaves the bind-mounted data of a deployed revision whose snapshot is missing (I-1)", async () => {
		const row = await make("nosnapdeployed", SIMPLE_COMPOSE);
		put(row, "app.txt", "version one");
		await deploy("nosnapdeployed");
		const current = await h.service.composeGet("nosnapdeployed");
		await h.service.composeSave({
			name: "nosnapdeployed",
			text: WITH_DATA,
			baseSha256: current.sha256,
		} as never);
		put(row, "data/live.db", "live at r2");
		await deploy("nosnapdeployed");
		// the snapshot of r2 failed (a git error, a race): no commit, so no recorded live-data lines
		h.service.store.updateRevision(row.id, 2, {
			filesCommit: null,
			filesChanged: null,
		});
		const plan = await h.service.filesRestorePlan({
			name: "nosnapdeployed",
			rev: 1,
		});
		expect(plan.delete).not.toContain("data/live.db");
		const back = await rollback("nosnapdeployed", 1);
		expect(revision(row, back.rev)?.result).toBe("succeeded");
		expect(text(row, "data/live.db")).toBe("live at r2");
	});

	test("a rollback leaves the bind-mounted data of a newer revision whose deploy failed after Start (I-1)", async () => {
		const row = await make("newerfailed", SIMPLE_COMPOSE);
		put(row, "app.txt", "version one");
		await deploy("newerfailed");
		put(row, "app.txt", "version two, longer");
		await deploy("newerfailed");
		const current = await h.service.composeGet("newerfailed");
		await h.service.composeSave({
			name: "newerfailed",
			text: WITH_DATA,
			baseSha256: current.sha256,
		} as never);
		put(row, "data/live.db", "live at r3");
		await deploy("newerfailed");
		// r3 started containers with the bind, then failed: r2 stays the deployed revision, r3 has no snapshot
		h.service.store.update(row.id, { deployedRev: 2 }, h.now.value);
		h.service.store.updateRevision(row.id, 3, {
			filesCommit: null,
			filesChanged: null,
			result: "failed",
		});
		const back = await rollback("newerfailed", 1);
		expect(revision(row, back.rev)?.result).toBe("succeeded");
		expect(text(row, "app.txt")).toBe("version one");
		expect(text(row, "data/live.db")).toBe("live at r3");
	});

	test("a rollback leaves what the running stack binds even when no revision's compose text names it (I-1)", async () => {
		const row = await make("frozenbinds", SIMPLE_COMPOSE);
		put(row, "app.txt", "version one");
		await deploy("frozenbinds");
		put(row, "app.txt", "version two, longer");
		await deploy("frozenbinds");
		// the running model binds ./uploads, which neither revision's compose text mentions (a panel mount, say)
		const layout = h.service.layoutOf(row);
		writeFileSync(
			layout.frozen,
			JSON.stringify({
				services: {
					app: {
						volumes: [
							{
								type: "bind",
								source: join(dirOf(row), "uploads"),
								target: "/u",
							},
						],
					},
				},
			}),
		);
		put(row, "uploads/a.bin", "live");
		const back = await rollback("frozenbinds", 1);
		expect(revision(row, back.rev)?.result).toBe("succeeded");
		expect(text(row, "uploads/a.bin")).toBe("live");
	});

	test("the second audit row has the actual counts and no paths", async () => {
		const row = await twoRevisions("audited");
		const back = await rollback("audited", 1);
		const rows = auditRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			action: "stack.rollback.files",
			target: `audited r${back.rev} from r1`,
			actor: null,
			detail: {
				filesRestored: 1,
				filesDeleted: 1,
				preRollback: expect.stringMatching(/^refs\/neo\/pre-rollback\/\d+$/),
			},
		});
		expect(JSON.stringify(rows)).not.toContain("app.txt");
		expect(revision(row, back.rev)).not.toBeNull();
	});

	test("a restore that fails (a link where a folder was) fails the job and leaves compose.yaml as it was", async () => {
		const row = await make("broken");
		put(row, "d/a.txt", "original");
		await deploy("broken");
		const changed = SIMPLE_COMPOSE.replace("3600", "7200");
		const current = await h.service.composeGet("broken");
		await h.service.composeSave({
			name: "broken",
			text: changed,
			baseSha256: current.sha256,
		} as never);
		await deploy("broken");
		rmSync(join(dirOf(row), "d"), { recursive: true });
		const outside = join(h.dirs.base, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(dirOf(row), "d"));
		const back = await rollback("broken", 1);
		expect(revision(row, back.rev)?.result).toBe("failed");
		expect(revision(row, back.rev)?.note).toContain("in the way");
		expect(readFileSync(h.service.layoutOf(row).composeFile, "utf8")).toBe(
			changed,
		);
		expect(existsSync(join(outside, "a.txt"))).toBe(false);
		const rows = auditRows();
		expect(rows.map((r) => r.action)).toEqual(["stack.rollback.files.failed"]);
		expect(h.service.store.byName("broken")?.deployedRev).toBe(2);
	});

	test("a rollback to a revision without a snapshot leaves the files and says so", async () => {
		const row = await twoRevisions("nosnap");
		h.service.store.updateRevision(row.id, 1, {
			filesCommit: null,
			filesChanged: null,
		});
		const back = await rollback("nosnap", 1);
		expect(revision(row, back.rev)?.result).toBe("succeeded");
		expect(text(row, "app.txt")).toBe("version two, longer");
		expect(existsSync(join(dirOf(row), "added-later.txt"))).toBe(true);
		expect(jobLog(revision(row, back.rev)?.jobId as string)).toContain(
			"Files are left as they are: r1 has no file snapshot",
		);
		expect(auditRows()).toEqual([]);
	});

	test("a snapshot of the pre-rollback files is kept for a week, then dropped", async () => {
		const row = await twoRevisions("week");
		await rollback("week", 1);
		h.now.value += STACK_FILES.PRE_ROLLBACK_KEEP_MS + 1000;
		put(row, "z.txt", "later");
		await deploy("week");
		expect(refsOf(row).join(" ")).not.toContain("pre-rollback");
	});

	test("a rollback of a stack without any snapshot (before this feature) changes nothing in the folder", async () => {
		const row = await make("old");
		put(row, "a.txt", "mine");
		await deploy("old");
		h.service.store.updateRevision(row.id, 1, { filesCommit: null });
		await deploy("old");
		chmodSync(join(dirOf(row), "a.txt"), 0o644);
		const back = await rollback("old", 1);
		expect(revision(row, back.rev)?.result).toBe("succeeded");
		expect(text(row, "a.txt")).toBe("mine");
	});
});
