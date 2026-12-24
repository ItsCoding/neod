import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ComposeModel,
	type ComposeProject,
	nodeWallPaths,
	wallDeniedError,
	wallSetupError,
} from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stackLayout } from "./layout.js";
import { checkStack, checkStacks } from "./wall-check.js";

let base: string;
let roots: { projects: string; state: string };
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-wall-check-"));
	roots = { projects: join(base, "projects"), state: join(base, "state") };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const stack = {
	id: "abcdefghijkl",
	name: "blog",
	source: { kind: "inline" as const },
};

/** The stack's folders with a compose file, deployed (a frozen model beside its state) unless said otherwise. */
function onDisk(deployed = true) {
	const l = stackLayout(roots, stack);
	mkdirSync(l.projectDir, { recursive: true });
	mkdirSync(l.neoDir, { recursive: true });
	writeFileSync(l.composeFile, "services:\n  web:\n    image: busybox:1.36\n");
	writeFileSync(l.stackEnv, "");
	writeFileSync(l.secretsEnv, 'S="neo-t-secret-value-1"\n');
	if (deployed) {
		for (const file of [l.frozen, l.frozenEnv, l.override])
			writeFileSync(file, "");
	}
	return l;
}

function compose(
	answer: (project: ComposeProject) => ComposeModel | Error = () => ({
		services: { web: { image: "busybox" } },
	}),
) {
	const asked: ComposeProject[] = [];
	return {
		asked,
		deps: {
			roots,
			work: join(base, "work"),
			compose: {
				config: async (project: ComposeProject) => {
					asked.push(project);
					const got = answer(project);
					if (got instanceof Error) throw got;
					return { model: got, warnings: [] };
				},
			},
		},
	};
}

const model = (service: Record<string, unknown>): ComposeModel => ({
	services: { web: service },
});

describe("whether the limit would stop a stack", () => {
	test("a deployed one is asked as its next start and as its next deploy call it", async () => {
		const l = onDisk();
		const c = compose();
		expect(await checkStack(c.deps, stack)).toEqual({
			name: "blog",
			problem: null,
		});
		expect(c.asked.map((p) => p.files)).toEqual([
			[l.frozen, l.override],
			[l.composeFile],
		]);
		for (const p of c.asked) {
			expect(p.root).toBe(l.projectDir);
			expect(p.reads).toEqual([l.neoDir]);
		}
	});

	test("one never deployed: its compose file alone", async () => {
		const l = onDisk(false);
		const c = compose();
		expect((await checkStack(c.deps, stack)).problem).toBeNull();
		expect(c.asked.map((p) => p.files)).toEqual([[l.composeFile]]);
	});

	test.each([
		["refused", wallDeniedError({ path: "/srv/x/neo-t-secret-value-1" })],
		["not limitable", wallSetupError("adding landlock rule failed")],
	])(
		"a call that is %s is a problem, without secret values",
		async (_w, error) => {
			onDisk();
			const found = await checkStack(compose(() => error).deps, stack);
			expect(found.problem).toContain(
				error.reason === "denied" ? "which is outside" : "could not limit",
			);
			expect(found.problem).not.toContain("neo-t-secret-value-1");
		},
	);

	test("a failure of the next deploy's file alone counts when the limit made it", async () => {
		const l = onDisk();
		const refused = wallDeniedError({ path: "/srv/x.env" });
		const c = compose((p) =>
			p.files[0] === l.composeFile ? refused : model({ image: "busybox" }),
		);
		expect((await checkStack(c.deps, stack)).problem).toBe(refused.message);
		const other = compose((p) =>
			p.files[0] === l.composeFile
				? new Error("required variable S is missing")
				: model({ image: "busybox" }),
		);
		expect(await checkStack(other.deps, stack)).toEqual({
			name: "blog",
			problem: null,
		});
	});

	test("any other failure is not laid at the limit's door", async () => {
		onDisk();
		expect(
			await checkStack(
				compose(() => new Error("yaml: line 2: bad")).deps,
				stack,
			),
		).toEqual({ name: "blog", problem: null, unchecked: "yaml: line 2: bad" });
	});

	test("what neod itself would not let Compose near is not run", async () => {
		const l = onDisk(false);
		writeFileSync(
			l.composeFile,
			"include:\n  - /etc/neo/neo.env\nservices: {}\n",
		);
		const c = compose();
		const found = await checkStack(c.deps, stack);
		expect(found.problem).toBeNull();
		expect(found.unchecked).toBeDefined();
		expect(c.asked).toEqual([]);
	});

	test("a build folder outside is given; a link that leads out of the stack's folder is not, and is named with its way out", async () => {
		const l = onDisk();
		const outside = join(base, "shared-code");
		mkdirSync(outside);
		expect(
			(await checkStack(compose(() => model({ build: outside })).deps, stack))
				.problem,
		).toBeNull();
		symlinkSync(outside, join(l.projectDir, "linked"));
		expect(
			(
				await checkStack(
					compose(() => model({ build: join(l.projectDir, "linked") })).deps,
					stack,
				)
			).problem,
		).toBe(
			`The build follows a link: linked leads to ${realpathSync(outside)}, which is outside this stack's folder. Put the files themselves into the stack's folder, or write ${realpathSync(outside)} in the compose file's build section, then deploy.`,
		);
	});

	test("an additional context that is a link leading out: found before a deploy would build it empty", async () => {
		const l = onDisk();
		mkdirSync(join(base, "data"));
		symlinkSync(join(base, "data"), join(l.projectDir, "common"));
		const found = await checkStack(
			compose(() =>
				model({
					build: {
						context: ".",
						additional_contexts: { more: join(l.projectDir, "common") },
					},
				}),
			).deps,
			stack,
		);
		expect(found.problem).toContain("common leads to");
	});

	test("a build input neod may not read: found before a deploy stops on it", async () => {
		const l = onDisk();
		const locked = join(l.projectDir, "locked");
		mkdirSync(locked, { mode: 0o000 });
		const found = await checkStack(
			compose(() => model({ build: locked })).deps,
			stack,
		);
		chmodSync(locked, 0o700);
		expect(found.problem).toContain(`neod may not read ${locked}`);
	});

	test("a stack folder that may be entered but not listed is no build input", async () => {
		const l = onDisk();
		chmodSync(l.projectDir, 0o300);
		const found = await checkStack(compose().deps, stack);
		chmodSync(l.projectDir, 0o700);
		expect(found.problem).toBeNull();
	});

	test("a build section that names a path of neod's", async () => {
		onDisk();
		const found = await checkStack(
			compose(() => model({ build: "/var/lib/neo" })).deps,
			stack,
		);
		expect(found.problem).toBe(
			"The build section names /var/lib/neo, which neod does not let a build open.",
		);
	});

	test.each(["seccomp=", "seccomp:"])(
		"a %s profile outside the stack's folders",
		async (prefix) => {
			const l = onDisk();
			const profile = join(base, "profile.json");
			writeFileSync(profile, "{}");
			writeFileSync(join(l.projectDir, "own.json"), "{}");
			const withProfile = (path: string) =>
				compose(() => model({ security_opt: [`${prefix}${path}`] })).deps;
			expect((await checkStack(withProfile(profile), stack)).problem).toContain(
				`It tried to open ${profile}`,
			);
			for (const path of [
				"./own.json",
				join(l.projectDir, "own.json"),
				"unconfined",
				'{"defaultAction":"SCMP_ACT_ALLOW"}',
				"/not/there.json",
			])
				expect(
					(await checkStack(withProfile(path), stack)).problem,
					path,
				).toBeNull();
		},
	);

	test("a folder that never answers is left out, and Compose is not started on it", async () => {
		onDisk();
		const c = compose();
		const found = await checkStack(
			{ ...c.deps, answerMs: 10, stat: () => new Promise(() => {}) },
			stack,
		);
		expect(found).toEqual({
			name: "blog",
			problem: null,
			unchecked: "its folder does not answer",
		});
		expect(c.asked).toEqual([]);
	});

	test("a share that hangs is asked once, however many stacks are on it", async () => {
		onDisk();
		const c = compose();
		let asked = 0;
		const found = await checkStacks(
			{
				...c.deps,
				answerMs: 10,
				mounts: [roots.projects],
				stat: () => {
					asked++;
					return new Promise(() => {});
				},
			},
			[stack, { ...stack, id: "bcdefghijklm", name: "second" }],
		);
		expect(found.map((f) => f.unchecked)).toEqual([
			"its folder does not answer",
			"its folder does not answer",
		]);
		expect(asked).toBe(1);
	});

	test("a named folder that never answers: the stack is left out, and no rule is looked up for it", async () => {
		onDisk();
		const outside = join(base, "share");
		const looked: string[] = [];
		const c = compose(() => model({ build: outside }));
		const found = await checkStack(
			{
				...c.deps,
				answerMs: 10,
				stat: (path) =>
					path === outside ? new Promise(() => {}) : Promise.resolve(),
				wallPaths: {
					...nodeWallPaths,
					real: (path) => {
						looked.push(path);
						return nodeWallPaths.real(path);
					},
				},
			},
			stack,
		);
		expect(found.unchecked).toBe(
			"a folder or file its compose file names does not answer",
		);
		expect(looked).not.toContain(outside);
	});

	test("many build folders: the rules are made once, not once for each", async () => {
		onDisk();
		const services = Object.fromEntries(
			Array.from({ length: 300 }, (_, i) => {
				const dir = join(base, "outside", String(i));
				mkdirSync(dir, { recursive: true });
				return [`s${i}`, { build: dir }];
			}),
		);
		let asked = 0;
		const found = await checkStack(
			{
				...compose(() => ({ services })).deps,
				wallPaths: {
					...nodeWallPaths,
					real: (path) => {
						// one of the folders never given as a whole: looked up when rules are made
						if (path === "/mnt") asked++;
						return nodeWallPaths.real(path);
					},
				},
			},
			stack,
		);
		expect(found.problem).toBeNull();
		expect(asked).toBeLessThanOrEqual(2);
	});

	test("a deployed build cache written as a relative path is named", async () => {
		onDisk();
		const found = await checkStack(
			compose(() =>
				model({
					build: { context: ".", cache_to: ["type=local,dest=cache"] },
				}),
			).deps,
			stack,
		);
		expect(found.problem).toContain("relative path");
	});

	test("one stack at a time, and none after neod says to stop", async () => {
		onDisk();
		let stop = false;
		const c = compose(() => {
			stop = true;
			return model({ image: "busybox" });
		});
		const found = await checkStacks(
			c.deps,
			[stack, { ...stack, id: "bcdefghijklm", name: "second" }],
			() => stop,
		);
		expect(found.map((f) => f.name)).toEqual(["blog"]);
	});
});
