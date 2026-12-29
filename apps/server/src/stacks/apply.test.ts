import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createRealDocker, type HostDrivers } from "@neo/host";
import type { StackApplyInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type ApplyEnv, applyStack } from "./apply.js";
import { recoverApplyState } from "./apply-journal.js";
import { StackFiles } from "./files-snapshot.js";
import { type StackLayout, stackLayout } from "./layout.js";

// applyStack reads no database and no vault: everything comes in with the input. These tests give it neither.

const SECRET = "neo-apply-secret-value-1";
const COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ./data:/data\n";

let base: string;
let host: HostDrivers;
let layout: StackLayout;
let logged: string[];
let clock: number;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-apply-")));
	host = createHost({ NEO_HOST: "mock" });
	layout = stackLayout(
		{ projects: join(base, "projects"), state: join(base, "state") },
		{ id: "abcdef123456", name: "web", source: { kind: "inline" } },
	);
	mkdirSync(join(layout.projectDir, "data"), { recursive: true });
	writeFileSync(layout.composeFile, COMPOSE);
	writeFileSync(join(layout.projectDir, "data", "keep.txt"), "mine\n");
	logged = [];
	clock = 1_800_000_000_000;
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

function inputOf(
	over: Partial<StackApplyInput> = {},
	command = "sleep 3600",
): StackApplyInput {
	return {
		v: 1,
		jobId: "job-1",
		stackId: "abcdef123456",
		name: "web",
		action: "deploy",
		revision: 1,
		sourceKind: "inline",
		commit: null,
		env: { plain: { A: "1" }, secret: { TOKEN: SECRET } },
		frozen: {
			services: {
				web: {
					image: "busybox:1.36",
					command,
				},
			},
		},
		frozenEnv: "",
		override: `services:\n  web:\n    labels:\n      dev.neo.stack: abcdef123456\n      note: ${command}\n`,
		hooks: { pre: "", post: "" },
		recreateNetworks: false,
		registryAuth: [],
		snapshot: { keepRevs: [1], previousCommit: null, exclude: [] },
		proxyIps: {},
		remove: null,
		service: null,
		...over,
	};
}

function envOf(over: Partial<ApplyEnv> = {}): ApplyEnv {
	return {
		docker: host.docker,
		layout,
		log: (line) => logged.push(line),
		signal: new AbortController().signal,
		clock: () => clock,
		started: clock,
		files: new StackFiles({ stateRoot: layout.neoDir, clock: () => clock }),
		step: () => {},
		progress: () => {},
		...over,
	};
}

/** The plan's claim: the model beside the old one, written before apply (the check for deploys in flight reads it). */
const set = () =>
	[
		layout.frozen,
		layout.frozenEnv,
		layout.override,
		layout.deployed,
		layout.deployedOverride,
	].map((path) => (existsSync(path) ? readFileSync(path, "utf8") : null));

describe("applyStack without a database or a vault", () => {
	test("a deploy writes the files, pulls, starts and verifies on the mock host", async () => {
		const result = await applyStack(inputOf(), envOf());
		expect(result.images).toHaveLength(1);
		expect(result.step).toBe("Verify");
		expect(result.filesCommit).toMatch(/^[0-9a-f]{40}/);
		expect(readFileSync(layout.secretsEnv, "utf8")).toContain(SECRET);
		expect(existsSync(layout.frozen)).toBe(true);
		expect(existsSync(layout.frozenNext)).toBe(false);
		expect(readdirSync(layout.neoDir)).not.toContain("apply.commit");
		const containers = await host.docker.containers({ project: "web" });
		expect(containers.map((c) => c.state)).toEqual(["running"]);
		expect(logged.join("\n")).not.toContain(SECRET);
	});

	test("a build folder no build may open ends the deploy before `up`, with the way out", async () => {
		let started = false;
		host.docker.compose.up = async () => {
			started = true;
		};
		const input = inputOf({
			frozen: {
				services: {
					web: { image: "busybox:1.36", build: { context: "/var/lib/neo" } },
				},
			},
		});
		await expect(applyStack(input, envOf())).rejects.toThrow(
			"The build section names /var/lib/neo, which is or leads to a folder of neod's or of the system",
		);
		expect(started).toBe(false);
	});

	/** The mock host, with the real limit judging what a build would find closed. */
	function limit(wall: "on" | "off" = "on") {
		const real = createRealDocker({
			wall,
			exec: async (_file, args) =>
				args.at(-1) === "/etc/passwd"
					? { code: 1, stdout: "", stderr: "cat: Permission denied\n" }
					: { code: 0, stdout: "", stderr: "" },
			wallRoots: {
				stacks: join(base, "projects"),
				state: join(base, "state"),
			},
		});
		host.docker.compose.closedBuildInput = real.compose.closedBuildInput;
		const started: Parameters<typeof host.docker.compose.up>[1][] = [];
		const up = host.docker.compose.up.bind(host.docker.compose);
		host.docker.compose.up = async (p, o) => {
			started.push(o);
			return up(p, o);
		};
		return started;
	}

	/** A deploy whose service builds with a second folder, `common` in the stack's folder. */
	const sharedCode = () =>
		inputOf({
			frozen: {
				services: {
					web: {
						image: "busybox:1.36",
						build: {
							context: ".",
							additional_contexts: {
								more: join(layout.projectDir, "common"),
							},
						},
					},
				},
			},
		});

	/** `common` as a link to a folder of the owner's that is not the stack's. */
	const linkCommon = () => {
		mkdirSync(join(base, "data"), { recursive: true });
		rmSync(join(layout.projectDir, "common"), { recursive: true, force: true });
		symlinkSync(join(base, "data"), join(layout.projectDir, "common"));
	};

	test("a build input the limit keeps closed ends the deploy before `up`: it would arrive empty", async () => {
		linkCommon();
		const started = limit();
		await expect(applyStack(sharedCode(), envOf())).rejects.toThrow(
			`The build follows a link: common leads to ${join(base, "data")}, which is outside this stack's folder.`,
		);
		expect(started).toEqual([]);
	});

	test("with the limit off the same build runs", async () => {
		linkCommon();
		const started = limit("off");
		await applyStack(sharedCode(), envOf());
		expect(started).toHaveLength(1);
	});

	test("an `up` then builds nothing, says why, and starts what is there", async () => {
		mkdirSync(join(layout.projectDir, "common"));
		const started = limit();
		await applyStack(sharedCode(), envOf());
		linkCommon();
		logged.length = 0;
		await applyStack(inputOf({ action: "up" }), envOf());
		expect(started[1]).toMatchObject({ noBuild: true });
		expect(started[1]?.builds).toBeUndefined();
		expect(logged.join("\n")).toContain(
			`common leads to ${join(base, "data")}, which is outside this stack's folder.`,
		);
		expect(logged.join("\n")).toContain("A missing image is not built.");
	});

	test("an `up` whose look at the build fails builds nothing, and says Docker's own error first", async () => {
		await applyStack(sharedCode(), envOf());
		host.docker.compose.closedBuildInput = async () => {
			throw new Error("setpriv did not run");
		};
		const started: unknown[] = [];
		host.docker.compose.up = async (_p, o) => {
			started.push(o);
			throw new Error("port is already allocated");
		};
		await expect(
			applyStack(inputOf({ action: "up" }), envOf()),
		).rejects.toThrow(
			/^port is already allocated \(A missing image was not built: neod could not look at what a build would read\.\)$/,
		);
		expect(started).toEqual([expect.objectContaining({ noBuild: true })]);
	});

	test("after Docker lost its layers: made again, images fetched, and one that was off is not started", async () => {
		await applyStack(inputOf(), envOf());
		const states = async () =>
			(await host.docker.containers({ all: true }))
				.filter((c) => c.project === inputOf().name)
				.map((c) => [c.id, c.state] as const);
		const before = await states();
		expect(before.length).toBeGreaterThan(0);
		const started: unknown[] = [];
		const up = host.docker.compose.up;
		host.docker.compose.up = async (p, o) => {
			started.push(o);
			return up(p, o);
		};
		await applyStack(inputOf({ action: "up", recreate: "stopped" }), envOf());
		const off = await states();
		expect(off.map(([, state]) => state)).toEqual(before.map(() => "created"));
		expect(off.map(([id]) => id)).not.toEqual(before.map(([id]) => id));
		await applyStack(inputOf({ action: "up", recreate: "started" }), envOf());
		expect((await states()).map(([, state]) => state)).toEqual(
			before.map(() => "running"),
		);
		expect(started).toEqual([
			expect.objectContaining({ pull: "missing", noStart: true }),
			expect.objectContaining({ pull: "missing", recreate: true }),
		]);
	});

	test("an `up` with the limit off says so in its log", async () => {
		await applyStack(inputOf(), envOf());
		host.docker.wall = async () => ({ on: false, why: "off" });
		logged.length = 0;
		await applyStack(inputOf({ action: "up" }), envOf());
		expect(logged.join("\n")).toContain(
			"Compose runs without its second protection",
		);
	});

	/** How a build asks for its folders, where the stack's folder answers after `after` ms. */
	const slowFolder = (after: number) => ({
		answerMs: 10,
		patientMs: 200,
		stat: (path: string) =>
			path === layout.projectDir
				? new Promise((done) => setTimeout(done, after))
				: Promise.resolve(),
	});

	test("a build waits for a share that wakes, and says so", async () => {
		await applyStack(sharedCode(), envOf({ asking: slowFolder(60) }));
		expect(logged.join("\n")).toContain(
			`${layout.projectDir} does not answer yet (a sleeping disk needs a moment): waiting up to 30 seconds`,
		);
	});

	test("a folder that stays silent ends a deploy, and an `up` builds nothing", async () => {
		await applyStack(sharedCode(), envOf());
		const started = limit();
		const asking = slowFolder(60_000);
		await expect(applyStack(sharedCode(), envOf({ asking }))).rejects.toThrow(
			`${layout.projectDir}, which this build needs, did not answer within 30 seconds`,
		);
		expect(started).toEqual([]);
		await applyStack(inputOf({ action: "up" }), envOf({ asking }));
		expect(started).toEqual([expect.objectContaining({ noBuild: true })]);
	});

	test("an action and a removal work on what the deploy left", async () => {
		await applyStack(inputOf(), envOf());
		await applyStack(inputOf({ action: "stop" }), envOf());
		expect(
			(await host.docker.containers({ project: "web", all: true })).map(
				(c) => c.state,
			),
		).toEqual(["exited"]);
		await applyStack(inputOf({ action: "start" }), envOf());
		const removed = await applyStack(
			inputOf({
				action: "remove",
				remove: {
					composeDir: layout.composeDir,
					composeFile: layout.composeFile,
					projectDir: layout.projectDir,
					neoDir: layout.neoDir,
					projectsRoot: join(base, "projects"),
					removeVolumes: false,
					removeProjectDir: true,
				},
			}),
			envOf({ layout: undefined }),
		);
		expect(removed.step).toBe("remove");
		expect(await host.docker.containers({ project: "web", all: true })).toEqual(
			[],
		);
		expect(existsSync(layout.projectDir)).toBe(false);
	});

	test("it learns every value of the input before its first log line", async () => {
		const compose = host.docker.compose;
		compose.up = async (_p, o) => {
			o.onLine(`the daemon said no (TOKEN=${SECRET})`);
			throw new Error(`failed with ${SECRET}`);
		};
		await expect(applyStack(inputOf(), envOf())).rejects.toThrow();
		expect(logged.length).toBeGreaterThan(0);
		expect(logged.join("\n")).not.toContain(SECRET);
		expect(logged.join("\n")).toContain("[redacted]");
	});

	test("a registry password is learned too", async () => {
		const compose = host.docker.compose;
		compose.pull = async (_p, o) => {
			o.onLine("login with hunter2-registry-pass");
		};
		await applyStack(
			inputOf({
				registryAuth: [
					{
						host: "registry.example.com",
						username: "user",
						password: "hunter2-registry-pass",
					},
				],
			}),
			envOf(),
		);
		expect(logged.join("\n")).not.toContain("hunter2-registry-pass");
	});
});

describe("kill the apply at every state change", () => {
	/** The points a deploy over an old one passes, in order. */
	async function pointsOfASecondDeploy(): Promise<string[]> {
		await applyStack(inputOf(), envOf());
		const seen: string[] = [];
		await applyStack(
			inputOf({ jobId: "job-2", revision: 2 }, "sleep 7200"),
			envOf({ kill: (p) => seen.push(p) }),
		);
		return seen;
	}

	class Killed extends Error {}

	test("every start after a kill finds the old set or the new set, and nothing of the owner's is gone", async () => {
		const all = await pointsOfASecondDeploy();
		expect(all).toContain("wrote:frozenNext");
		expect(all).toContain("wrote:deployedNext");
		expect(all).toContain("marker");
		expect(all).toContain("renamed:frozen");
		expect(all.at(-1)).toBe("marker-removed");
		// the sets to compare with
		rmSync(base, { recursive: true, force: true });
		mkdirSync(base);
		for (const point of all) {
			for (const mode of [{ deploy: true }, { deploy: false }]) {
				rmSync(layout.neoDir, { recursive: true, force: true });
				rmSync(layout.projectDir, { recursive: true, force: true });
				mkdirSync(join(layout.projectDir, "data"), { recursive: true });
				writeFileSync(layout.composeFile, COMPOSE);
				writeFileSync(join(layout.projectDir, "data", "keep.txt"), "mine\n");
				await applyStack(inputOf(), envOf());
				const old = set();
				await expect(
					applyStack(
						inputOf({ jobId: "job-2", revision: 2 }, "sleep 7200"),
						envOf({
							kill: (p) => {
								if (p === point) throw new Killed(point);
							},
						}),
					),
				).rejects.toBeInstanceOf(Killed);
				recoverApplyState(layout, mode);
				const got = set();
				const label = `${point} / ${mode.deploy ? "deploy" : "action"}`;
				const isOld = JSON.stringify(got) === JSON.stringify(old);
				const isNew =
					got[0] === JSON.stringify(inputOf({}, "sleep 7200").frozen) &&
					got[2] === inputOf({}, "sleep 7200").override;
				// never a mix: all five files are the old ones, or all are the new ones
				expect(isOld || isNew, label).toBe(true);
				if (isNew) {
					expect(got[4], label).toBe(inputOf({}, "sleep 7200").override);
					expect(got[3], label).not.toBeNull();
				}
				// before the marker the old set stays, from the marker on the new one is finished
				const beforeMarker = !all.slice(all.indexOf("marker")).includes(point);
				expect(isOld, label).toBe(beforeMarker);
				expect(existsSync(join(layout.neoDir, "apply.commit")), label).toBe(
					false,
				);
				// what is the owner's
				expect(readFileSync(layout.composeFile, "utf8"), label).toBe(COMPOSE);
				expect(
					readFileSync(join(layout.projectDir, "data", "keep.txt"), "utf8"),
					label,
				).toBe("mine\n");
			}
		}
	});

	test("a removal that is cut off after the containers went leaves the folder, and a second removal finishes it", async () => {
		await applyStack(inputOf(), envOf());
		const remove = inputOf({
			action: "remove",
			remove: {
				composeDir: layout.composeDir,
				composeFile: layout.composeFile,
				projectDir: layout.projectDir,
				neoDir: layout.neoDir,
				projectsRoot: join(base, "projects"),
				removeVolumes: false,
				removeProjectDir: true,
			},
		});
		await expect(
			applyStack(
				remove,
				envOf({
					layout: undefined,
					kill: (p) => {
						if (p === "removed:containers") throw new Killed(p);
					},
				}),
			),
		).rejects.toBeInstanceOf(Killed);
		expect(existsSync(join(layout.projectDir, "data", "keep.txt"))).toBe(true);
		await applyStack(remove, envOf({ layout: undefined }));
		expect(existsSync(layout.projectDir)).toBe(false);
	});
});

describe("our own bookkeeping after `up` has worked", () => {
	const git = () => {
		const calls: string[] = [];
		return {
			calls,
			running: {
				record: (commit: string | null) => calls.push(`record:${commit}`),
				swapped: () => calls.push("swapped"),
			},
		};
	};

	test("a marker that cannot be written: the deploy goes on with the plain renames and the owner is told", async () => {
		await applyStack(inputOf(), envOf());
		// the temporary marker name is taken by a folder: opening it fails like a full disk would
		mkdirSync(join(layout.neoDir, "apply.commit.tmp"));
		const result = await applyStack(
			inputOf({ jobId: "job-2", revision: 2 }, "sleep 7200"),
			envOf(),
		);
		expect(result.note).toContain("without the safety marker");
		expect(logged.join("\n")).toContain("without the safety marker");
		expect(readFileSync(layout.frozen, "utf8")).toContain("sleep 7200");
		expect(existsSync(layout.frozenNext)).toBe(false);
		expect(existsSync(join(layout.neoDir, "apply.commit"))).toBe(false);
	});

	test("state files that cannot be saved at all: the containers keep running the new version, nothing is put back, the owner is told", async () => {
		const g = git();
		// a folder with something in it where `frozen.json` goes: no rename can replace it
		mkdirSync(layout.frozen, { recursive: true });
		writeFileSync(join(layout.frozen, "x"), "x");
		mkdirSync(join(layout.neoDir, "apply.commit.tmp"));
		await expect(
			applyStack(
				inputOf({ commit: "a".repeat(40), sourceKind: "git" }),
				envOf({ running: g.running }),
			),
		).rejects.toThrow(/running its new version.*could not save/);
		// the project folder is never put back under the running containers
		expect(g.calls[0]).toBe("swapped");
		expect(
			(await host.docker.containers({ project: "web" })).map((c) => c.state),
		).toEqual(["running"]);
		expect(logged.join("\n")).toContain("could not be saved");
	});

	test("an error that is not the file system's (a kill) is not swallowed", async () => {
		class Killed extends Error {}
		await expect(
			applyStack(
				inputOf(),
				envOf({
					kill: (p) => {
						if (p === "marker") throw new Killed(p);
					},
				}),
			),
		).rejects.toBeInstanceOf(Killed);
	});
});

describe("on a box (`boxed`): only what the deploy or a start or stop of an inline stack may ask", () => {
	test.each<[string, Partial<StackApplyInput>]>([
		["a sleep's pause", { action: "pause" }],
		["a service in a deploy", { service: "web" as never }],
		["a removal", { action: "remove" }],
		["a git stack", { sourceKind: "git" }],
		["a folder stack", { sourceKind: "directory" }],
		["a commit", { commit: "a".repeat(40) }],
		["a pre hook", { hooks: { pre: "id", post: "" } }],
		["a post hook", { hooks: { pre: "", post: "id" } }],
		["an address on neo-proxy", { proxyIps: { web: "172.30.0.2" } }],
		["a local image", { frozen: { services: { web: { image: "local/a" } } } }],
	])("%s is refused before anything is written", async (_what, over) => {
		await expect(
			applyStack(inputOf(over), envOf({ boxed: true })),
		).rejects.toThrow("This box does not do that");
		expect(existsSync(layout.stackEnv)).toBe(false);
		expect(existsSync(layout.frozenNext)).toBe(false);
	});

	test("an inline deploy runs", async () => {
		const result = await applyStack(inputOf(), envOf({ boxed: true }));
		expect(result.step).toBe("Verify");
	});
});
