import {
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
