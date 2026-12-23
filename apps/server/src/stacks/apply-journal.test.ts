import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	commitSet,
	type KillPoint,
	markerPath,
	NewerMarkerError,
	recoverApplyState,
} from "./apply-journal.js";
import { type StackLayout, stackLayout } from "./layout.js";

let base: string;
let layout: StackLayout;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-journal-"));
	layout = stackLayout(
		{ projects: join(base, "projects"), state: join(base, "state") },
		{ id: "abcdef123456", name: "web", source: { kind: "inline" } },
	);
	mkdirSync(layout.neoDir, { recursive: true });
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);

/** The files of the set as the next reader sees them. */
function setOf(): Record<string, string | null> {
	const read = (path: string) =>
		existsSync(path) ? readFileSync(path, "utf8") : null;
	return {
		frozen: read(layout.frozen),
		frozenEnv: read(layout.frozenEnv),
		override: read(layout.override),
		deployed: read(layout.deployed),
		deployedOverride: read(layout.deployedOverride),
		runningCommit: read(layout.runningCommit),
	};
}

function writeOld(): void {
	writeFileSync(layout.frozen, "old-frozen");
	writeFileSync(layout.frozenEnv, "old-env");
	writeFileSync(layout.override, "old-override");
	writeFileSync(layout.deployed, "old-deployed");
	writeFileSync(layout.deployedOverride, "old-shown");
	writeFileSync(layout.runningCommit, `${C1}\n`);
}

function writeNext(opts: { merged: boolean; git: boolean }): void {
	writeFileSync(layout.frozenNext, "new-frozen");
	writeFileSync(layout.frozenEnvNext, "new-env");
	writeFileSync(layout.overrideNext, "new-override");
	writeFileSync(layout.deployedOverrideNext, "new-shown");
	if (opts.merged) writeFileSync(layout.deployedNext, "new-deployed");
	if (opts.git) writeFileSync(layout.runningCommitNext, `${C2}\n`);
}

/** The kill: thrown from the point where the job "died". */
class Killed extends Error {}
const killAt =
	(wanted: string): KillPoint =>
	(point) => {
		if (point === wanted) throw new Killed(point);
	};

function points(opts: { merged: boolean; git: boolean }): string[] {
	writeOld();
	writeNext(opts);
	const seen: string[] = [];
	commitSet(layout, "job1", (p) => seen.push(p));
	return seen;
}

const CASES = [
	{ name: "a git stack with a merged view", merged: true, git: true },
	{ name: "an inline stack with a merged view", merged: true, git: false },
	{
		name: "an inline stack whose merged view could not be made",
		merged: false,
		git: false,
	},
];

describe("commitSet and recoverApplyState: a kill at every point leaves the old or the new set", () => {
	for (const c of CASES) {
		describe(c.name, () => {
			test("with no kill the new set is in place and no marker or *.next of the set is left", () => {
				points(c);
				const set = setOf();
				expect(set.frozen).toBe("new-frozen");
				expect(set.override).toBe("new-override");
				expect(set.deployed).toBe(c.merged ? "new-deployed" : null);
				expect(set.runningCommit).toBe(c.git ? `${C2}\n` : `${C1}\n`);
				expect(existsSync(markerPath(layout))).toBe(false);
				expect(
					readdirSync(layout.neoDir).filter((f) => f.includes("next")),
				).toEqual([]);
			});

			test("it names the points where it can be cut off, from the sync to the removal of the marker", () => {
				const seen = points(c);
				expect(seen[0]).toBe("synced");
				expect(seen[1]).toBe("marker");
				expect(seen.at(-1)).toBe("marker-removed");
				expect(seen).toContain("renamed:frozen");
				expect(seen).toContain("renamed:override");
			});

			test("a kill at any point, then the next start (deploy or action): the old set or the new set as a whole", () => {
				const all = points(c);
				const oldSet = (() => {
					rmSync(layout.neoDir, { recursive: true });
					mkdirSync(layout.neoDir, { recursive: true });
					writeOld();
					return setOf();
				})();
				const newSet = (() => {
					rmSync(layout.neoDir, { recursive: true });
					mkdirSync(layout.neoDir, { recursive: true });
					writeOld();
					writeNext(c);
					commitSet(layout, "job1");
					return setOf();
				})();
				const results: Record<string, string> = {};
				for (const point of all) {
					for (const mode of [{ deploy: true }, { deploy: false }]) {
						rmSync(layout.neoDir, { recursive: true });
						mkdirSync(layout.neoDir, { recursive: true });
						writeOld();
						writeNext(c);
						expect(() => commitSet(layout, "job1", killAt(point))).toThrowError(
							Killed,
						);
						recoverApplyState(layout, mode);
						const got = setOf();
						const label = `${point} / ${mode.deploy ? "deploy" : "action"}`;
						const whole =
							JSON.stringify(got) === JSON.stringify(oldSet)
								? "old"
								: JSON.stringify(got) === JSON.stringify(newSet)
									? "new"
									: "MIX";
						results[label] = whole;
						expect(whole, label).not.toBe("MIX");
						// before the marker: the old set; from the marker on: the new set
						expect(whole, label).toBe(
							["synced"].includes(point) ? "old" : "new",
						);
						expect(existsSync(markerPath(layout)), label).toBe(false);
					}
				}
			});

			test("a kill in the middle of the recovery itself, then another start, ends in the new set", () => {
				const all = points(c).filter((p) => p !== "synced");
				for (const first of all) {
					for (const second of all) {
						rmSync(layout.neoDir, { recursive: true });
						mkdirSync(layout.neoDir, { recursive: true });
						writeOld();
						writeNext(c);
						expect(() => commitSet(layout, "job1", killAt(first))).toThrowError(
							Killed,
						);
						try {
							recoverApplyState(layout, { deploy: true }, killAt(second));
						} catch (error) {
							expect(error).toBeInstanceOf(Killed);
						}
						recoverApplyState(layout, { deploy: true });
						const set = setOf();
						expect(set.frozen, `${first} / ${second}`).toBe("new-frozen");
						expect(set.override).toBe("new-override");
						expect(set.frozenEnv).toBe("new-env");
						expect(set.deployedOverride).toBe("new-shown");
						expect(set.deployed).toBe(c.merged ? "new-deployed" : null);
						expect(set.runningCommit).toBe(c.git ? `${C2}\n` : `${C1}\n`);
					}
				}
			});
		});
	}

	test("a kill while the files are written (no marker yet): every start leaves the old set, and a failed attempt's *.next files stay for the footprints of an action", () => {
		writeOld();
		writeFileSync(layout.frozenNext, "new-frozen");
		writeFileSync(layout.overrideNext, "new-override");
		const old = setOf();
		recoverApplyState(layout, { deploy: false });
		expect(setOf()).toEqual(old);
		expect(existsSync(layout.frozenNext)).toBe(true);
		recoverApplyState(layout, { deploy: true });
		expect(setOf()).toEqual(old);
		expect(existsSync(layout.frozenNext)).toBe(true);
	});

	test("a half-written marker is no marker: the old set stays and the marker is gone", () => {
		writeOld();
		writeNext({ merged: true, git: false });
		writeFileSync(markerPath(layout), '{"v":1,"jo');
		const old = setOf();
		recoverApplyState(layout, { deploy: true });
		expect(setOf()).toEqual(old);
		expect(existsSync(markerPath(layout))).toBe(false);
	});

	test("a deploy's start drops the views of an attempt that never became the deployed one, an action's start does not", () => {
		writeOld();
		writeFileSync(layout.deployedNext, "stale");
		writeFileSync(layout.deployedOverrideNext, "stale");
		recoverApplyState(layout, { deploy: false });
		expect(existsSync(layout.deployedNext)).toBe(true);
		recoverApplyState(layout, { deploy: true });
		expect(existsSync(layout.deployedNext)).toBe(false);
		expect(existsSync(layout.deployedOverrideNext)).toBe(false);
	});

	test("the files of a version of neod from before the marker: a running.next.commit is promoted once frozen.json was renamed in, dropped when it was not or is torn", () => {
		writeOld();
		writeFileSync(layout.runningCommitNext, `${C2}\n`);
		recoverApplyState(layout, { deploy: true });
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${C2}\n`);
		expect(existsSync(layout.runningCommitNext)).toBe(false);
		writeFileSync(layout.runningCommitNext, `${C1}\n`);
		writeFileSync(layout.frozenNext, "attempt");
		recoverApplyState(layout, { deploy: true });
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${C2}\n`);
		expect(existsSync(layout.runningCommitNext)).toBe(false);
		writeFileSync(layout.runningCommitNext, "abc\n");
		rmSync(layout.frozenNext);
		recoverApplyState(layout, { deploy: true });
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${C2}\n`);
		expect(existsSync(layout.runningCommitNext)).toBe(false);
	});

	test("nothing but the stack's own state folder is touched: the project folder and the env files stay", () => {
		const project = layout.projectDir;
		mkdirSync(join(project, "data"), { recursive: true });
		writeFileSync(join(project, "compose.yaml"), "owner's file");
		writeFileSync(join(project, "data", "keep.txt"), "mine");
		writeFileSync(layout.stackEnv, "A=1\n");
		writeFileSync(layout.secretsEnv, "S=2\n");
		for (const point of points({ merged: true, git: false })) {
			rmSync(layout.neoDir, { recursive: true });
			mkdirSync(layout.neoDir, { recursive: true });
			writeFileSync(layout.stackEnv, "A=1\n");
			writeFileSync(layout.secretsEnv, "S=2\n");
			writeOld();
			writeNext({ merged: true, git: false });
			try {
				commitSet(layout, "job1", killAt(point));
			} catch {
				// the kill
			}
			recoverApplyState(layout, { deploy: true });
			expect(readFileSync(join(project, "compose.yaml"), "utf8")).toBe(
				"owner's file",
			);
			expect(readFileSync(join(project, "data", "keep.txt"), "utf8")).toBe(
				"mine",
			);
			expect(readFileSync(layout.stackEnv, "utf8")).toBe("A=1\n");
			expect(readFileSync(layout.secretsEnv, "utf8")).toBe("S=2\n");
		}
	});
});

describe("the marker is tied to the files it promotes", () => {
	const cut = (at: string): void => {
		writeOld();
		writeNext({ merged: true, git: true });
		try {
			commitSet(layout, "job1", killAt(at));
		} catch {
			// the kill
		}
	};

	test("neod rolled back to the version before the marker, a deploy there failed, then neod is updated again: nothing is promoted and nothing deleted", () => {
		cut("marker");
		const before = setOf();
		// the old neod: its deploy start drops the views, ignores the marker and writes its own *.next files; the deploy fails
		rmSync(layout.deployedNext);
		rmSync(layout.deployedOverrideNext);
		writeFileSync(layout.frozenNext, "failed-attempt-frozen");
		writeFileSync(layout.overrideNext, "failed-attempt-override");
		const logged: string[] = [];
		expect(
			recoverApplyState(layout, { deploy: false, log: (l) => logged.push(l) }),
		).toEqual({ rolledForward: false });
		expect(setOf()).toEqual(before);
		expect(setOf().deployed).toBe("old-deployed");
		expect(readFileSync(layout.frozenNext, "utf8")).toBe(
			"failed-attempt-frozen",
		);
		expect(existsSync(markerPath(layout))).toBe(false);
		expect(logged).toHaveLength(1);
	});

	test("the same when the old neod's deploy succeeded: its good files stay, the stale marker deletes nothing", () => {
		cut("marker");
		// a deploy of the old neod: its renames, no marker involved
		for (const [next, to, text] of [
			[layout.frozenNext, layout.frozen, "other-frozen"],
			[layout.overrideNext, layout.override, "other-override"],
		] as const) {
			writeFileSync(next, text);
			writeFileSync(to, text);
			rmSync(next);
		}
		rmSync(layout.deployedNext);
		rmSync(layout.deployedOverrideNext);
		rmSync(layout.runningCommitNext);
		writeFileSync(layout.deployed, "other-deployed");
		recoverApplyState(layout, { deploy: true });
		expect(readFileSync(layout.deployed, "utf8")).toBe("other-deployed");
		expect(readFileSync(layout.frozen, "utf8")).toBe("other-frozen");
		expect(existsSync(markerPath(layout))).toBe(false);
	});

	test("a marker is tied to the set by hash: one changed file stops the whole promotion", () => {
		cut("marker");
		writeFileSync(layout.overrideNext, "somebody else's override");
		recoverApplyState(layout, { deploy: false });
		expect(setOf().frozen).toBe("old-frozen");
		expect(setOf().override).toBe("old-override");
		expect(existsSync(layout.frozenNext)).toBe(true);
		expect(existsSync(markerPath(layout))).toBe(false);
	});

	test("a marker from a newer neod is left alone, logged, and refuses the start", () => {
		writeOld();
		writeNext({ merged: true, git: false });
		const text = JSON.stringify({ v: 2, job: "later", files: {}, more: 1 });
		writeFileSync(markerPath(layout), text);
		const old = setOf();
		const logged: string[] = [];
		for (const deploy of [true, false]) {
			expect(() =>
				recoverApplyState(layout, { deploy, log: (l) => logged.push(l) }),
			).toThrowError(NewerMarkerError);
		}
		expect(logged).toHaveLength(2);
		expect(readFileSync(markerPath(layout), "utf8")).toBe(text);
		expect(setOf()).toEqual(old);
		expect(existsSync(layout.frozenNext)).toBe(true);
	});

	test("a marker that parses as v 1 but is not a marker is torn and cleaned", () => {
		writeOld();
		writeNext({ merged: true, git: false });
		writeFileSync(markerPath(layout), '{"v":1,"job":"x"}');
		const old = setOf();
		recoverApplyState(layout, { deploy: false });
		expect(setOf()).toEqual(old);
		expect(existsSync(markerPath(layout))).toBe(false);
	});

	test("a marker that a kill left under its temporary name is removed", () => {
		writeOld();
		writeFileSync(`${markerPath(layout)}.tmp`, '{"v":1');
		recoverApplyState(layout, { deploy: false });
		expect(existsSync(`${markerPath(layout)}.tmp`)).toBe(false);
	});
});

describe("a marker that cannot be written", () => {
	test("falls back to the plain renames and says so", () => {
		writeOld();
		writeNext({ merged: true, git: true });
		// the temporary marker name is taken by a folder: opening it fails like a full disk would
		mkdirSync(`${markerPath(layout)}.tmp`);
		const done = commitSet(layout, "job1");
		expect(done.journaled).toBe(false);
		expect(done.reason).toBeTruthy();
		expect(setOf().frozen).toBe("new-frozen");
		expect(setOf().override).toBe("new-override");
		expect(setOf().deployed).toBe("new-deployed");
		expect(setOf().runningCommit).toBe(`${C2}\n`);
		expect(existsSync(markerPath(layout))).toBe(false);
	});
});
