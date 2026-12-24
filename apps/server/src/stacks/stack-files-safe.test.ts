import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { RiskCode } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { HomeBinds } from "./home-binds.js";
import { readStackFile, stackFileProblem } from "./stack-file.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

// What neod reads of a stack's own folder: an app may write there, so a link may not lead it elsewhere, and nothing that is
// not a plain file of a fair size is waited for or read. Stacks that are ordinary stay as they were.

const SECRET = "hunter2-not-of-this-stack";

let h: StackHarness;
let home = "";
let writers: ChildProcess[] = [];
/** How often Compose was asked for the model: a refused file must be refused before that. */
let configs = 0;

beforeEach(() => {
	const homeBinds = {
		folder: async () => home,
		probe: async () => home,
		report: async () => ({ folder: home, verdicts: {} }),
	} as unknown as HomeBinds;
	h = stackHarness({ homeBinds });
	home = join(h.dirs.base, "home");
	mkdirSync(join(home, ".ssh"), { recursive: true });
	mkdirSync(join(h.dirs.base, "outside"), { recursive: true });
	configs = 0;
	const compose = h.host.docker.compose;
	const config = compose.config.bind(compose);
	compose.config = (project, o) => {
		configs += 1;
		return config(project, o);
	};
});
afterEach(async () => {
	for (const writer of writers) writer.kill("SIGKILL");
	writers = [];
	await h.close();
});

const write = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};
const link = (path: string, target: string) => {
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true, recursive: true });
	symlinkSync(target, path);
};
/** A file that no stack's folder holds. */
const outside = (text = `SECRET=${SECRET}\n`, name = "secret.env") => {
	const path = join(h.dirs.base, "outside", name);
	write(path, text);
	return path;
};
/**
 * A pipe at `path`. Writers come again and again, late: code that waits for one goes on after a while and the test says so,
 * instead of hanging.
 */
const pipeAt = (path: string) => {
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	execFileSync("mkfifo", [path]);
	writers.push(
		spawn("sh", ["-c", 'while :; do sleep 4; : > "$0"; done', path], {
			stdio: "ignore",
		}),
	);
};

async function make(name: string, compose = SIMPLE_COMPOSE): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose }));
	return h.service.store.byName(name) as StackRow;
}
const dirOf = (row: StackRow) => h.service.layoutOf(row).projectDir;
async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}
/** The job's log; a job that said nothing has none. */
const logOf = (jobId: string): string => {
	const file = join(h.dirs.jobs, jobId, "log");
	return existsSync(file) ? readFileSync(file, "utf8") : "";
};
async function deploy(
	row: StackRow,
	o: { acknowledge?: RiskCode[]; shown?: string[] } = {},
) {
	const { jobId, rev } = await h.service.deploy({
		name: row.name,
		opId: opId(),
		acknowledge: o.acknowledge ?? [],
		...(o.shown ? { shown: o.shown } : {}),
	});
	await over(jobId);
	const revision = h.service.store.revision(row.id, rev);
	return {
		result: revision?.result,
		note: revision?.note ?? "",
		log: logOf(jobId),
	};
}
async function action(row: StackRow, verb: "stop" | "start" | "down" | "up") {
	const { jobId } = await h.service.action({
		name: row.name,
		opId: opId(),
		action: verb,
	});
	await over(jobId);
	return h.jobs.get(jobId);
}
const states = async (name: string) =>
	(await h.host.docker.containers({ project: name, all: true })).map(
		(c) => c.state,
	);

/** Refused with a sentence that names the file, before Compose read anything, and with nothing of the other file. */
async function refused(
	row: StackRow,
	file: string,
	why: RegExp,
	sentence = `neod does not read ${file}`,
) {
	configs = 0;
	const done = await deploy(row);
	expect(done.result).toBe("failed");
	expect(done.note).toContain(sentence);
	expect(done.note).toMatch(why);
	expect(done.note).not.toContain(SECRET);
	expect(done.note).not.toContain(join(h.dirs.base, "outside"));
	expect(done.log).not.toContain(SECRET);
	expect(configs).toBe(0);
}

describe("one file of a stack's folder", () => {
	const root = () => join(h.dirs.base, "one");
	beforeEach(() => mkdirSync(root(), { recursive: true }));
	const dirs = (withHome = false) => ({
		root: root(),
		home: withHome ? home : null,
	});

	test("is read when it is plain, also through a link inside the folder; nothing there is nothing", () => {
		write(join(root(), "conf/real.env"), "A=1");
		link(join(root(), ".env"), "conf/real.env");
		expect(readStackFile(join(root(), ".env"), dirs())).toBe("A=1");
		expect(readStackFile(join(root(), "none"), dirs())).toBeNull();
		expect(readStackFile(join(root(), "conf"), dirs())).toBeNull();
		link(join(root(), "dangling"), "conf/later");
		expect(readStackFile(join(root(), "dangling"), dirs())).toBeNull();
	});

	test("is not read through a link that leads outside, also one to nothing or through a linked folder", () => {
		link(join(root(), ".env"), outside());
		link(join(root(), "gone"), join(h.dirs.base, "outside/not-there"));
		link(join(root(), "sub"), join(h.dirs.base, "outside"));
		for (const file of [".env", "gone", "sub/secret.env"]) {
			const read = () => readStackFile(join(root(), file), dirs());
			expect(read).toThrow(
				`neod does not read ${file}: it is a link that leads outside the stack's folder`,
			);
			expect(read).not.toThrow(new RegExp(SECRET));
		}
	});

	test("may lead into the home folder when the caller gives one, but not into a dot folder there", () => {
		write(join(home, "app/.env"), "A=home");
		write(join(home, ".ssh/key"), SECRET);
		link(join(root(), ".env"), join(home, "app/.env"));
		link(join(root(), "key"), join(home, ".ssh/key"));
		expect(readStackFile(join(root(), ".env"), dirs(true))).toBe("A=home");
		expect(stackFileProblem(join(root(), ".env"), dirs())).toContain("link");
		expect(stackFileProblem(join(root(), "key"), dirs(true))).toContain("link");
	});

	test("is not waited for when it is a pipe, and not read when it is over the cap", () => {
		pipeAt(join(root(), "pipe"));
		const started = Date.now();
		expect(stackFileProblem(join(root(), "pipe"), dirs())).toBe(
			"neod does not read pipe: it is not a regular file. Put a plain file there",
		);
		expect(Date.now() - started).toBeLessThan(2000);
		write(join(root(), "big"), "x".repeat(2 * 1024 * 1024));
		expect(stackFileProblem(join(root(), "big"), dirs(), 1024 * 1024)).toBe(
			"neod does not read big: it is larger than 1 MB. Make it smaller",
		);
		expect(stackFileProblem(join(root(), "big"), dirs())).toBeNull();
	});
});

// On a server neod checks a new stack, and prepares a deploy for another box, in private folders of its own below
// /var/lib/neo: those are not refused for being neod's. A stack's folder that leads there is.
describe("neod's own folders", () => {
	const before = process.env.NEO_STAGING_DIR;
	afterEach(() => {
		if (before === undefined) delete process.env.NEO_STAGING_DIR;
		else process.env.NEO_STAGING_DIR = before;
	});

	test("are read when neod works in one, and not through a link of a stack's folder", async () => {
		const own = join(h.dirs.base, "own");
		write(join(own, "private/.env"), "A=1");
		process.env.NEO_STAGING_DIR = own;
		expect(
			readStackFile(join(own, "private/.env"), { root: join(own, "private") }),
		).toBe("A=1");
		const root = join(h.dirs.base, "app");
		link(join(root, ".env"), join(own, "private/.env"));
		expect(
			stackFileProblem(join(root, ".env"), {
				root,
				home: h.dirs.base,
			}),
		).toContain("link");
	});

	test("do not fail the check of a new stack", async () => {
		process.env.NEO_STAGING_DIR = h.dirs.tmp;
		const check = await h.service.validate({
			name: "fresh",
			text: SIMPLE_COMPOSE,
		});
		expect(check.issues.filter((i) => i.severity === "error")).toEqual([]);
	});
});

describe("a deploy refuses", () => {
	const LINK = /link that leads outside/;
	const NOT_PLAIN = /not a regular file/;

	test("a .env that is a link to elsewhere, and leaves what runs alone", async () => {
		const row = await make("env-link");
		expect((await deploy(row)).result).toBe("succeeded");
		const before = await states("env-link");
		link(join(dirOf(row), ".env"), outside());
		await refused(row, ".env", LINK);
		expect(await states("env-link")).toEqual(before);
		// (the running stack can still be stopped and started)
		expect((await action(row, "stop"))?.state).toBe("succeeded");
		expect((await action(row, "start"))?.state).toBe("succeeded");
	});

	test("a .env that is a pipe, without waiting for it", async () => {
		const row = await make("env-pipe");
		pipeAt(join(dirOf(row), ".env"));
		await refused(row, ".env", NOT_PLAIN);
	}, 30_000);

	const included = `include:\n  - sub/more.yaml\n${SIMPLE_COMPOSE}`;
	const extended = `${SIMPLE_COMPOSE}    extends:\n      file: sub/base.yaml\n      service: web\n`;
	const withEnvFile = `${SIMPLE_COMPOSE}    env_file: sub/app.env\n`;
	const withLabels = `${SIMPLE_COMPOSE}    label_file: sub/labels\n`;
	const built = "services:\n  web:\n    build: ./app\n";
	const OTHER = "services:\n  other:\n    image: busybox:1.36\n";

	test.each([
		["an env_file", withEnvFile, "sub/app.env", `SECRET=${SECRET}\n`],
		["a label_file", withLabels, "sub/labels", `a=${SECRET}\n`],
		["a Dockerfile", built, "app/Dockerfile", `# ${SECRET}\n`],
	])("%s that is a link to elsewhere", async (_what, compose, file, text) => {
		const row = await make("named", compose);
		link(join(dirOf(row), file), outside(text, "linked"));
		await refused(row, file, LINK);
	});

	test.each([
		["include", included, "sub/more.yaml"],
		["extends file", extended, "sub/base.yaml"],
	])(
		"a file of %s that is a link to elsewhere",
		async (what, compose, file) => {
			const row = await make("merged", compose);
			link(join(dirOf(row), file), outside(OTHER, "linked"));
			await refused(
				row,
				file,
				/must be inside the project folder/,
				`the ${what} ${file}`,
			);
		},
	);

	test("the .env beside an included file, when that is a link to elsewhere", async () => {
		const row = await make("nested", included);
		write(join(dirOf(row), "sub/more.yaml"), OTHER);
		link(join(dirOf(row), "sub/.env"), outside());
		await refused(row, "sub/.env", LINK);
	});

	test("the folder of a build, when that is a link to elsewhere", async () => {
		const row = await make("context", built);
		write(join(h.dirs.base, "outside/code/Dockerfile"), "FROM busybox\n");
		link(join(dirOf(row), "app"), join(h.dirs.base, "outside/code"));
		await refused(row, "app", LINK);
	});

	test.each([
		["an included file", included, "sub/more.yaml"],
		["an env_file", withEnvFile, "sub/app.env"],
	])(
		"%s that is a pipe, without waiting for it",
		async (_w, compose, file) => {
			const row = await make("pipes", compose);
			pipeAt(join(dirOf(row), file));
			await refused(row, file, NOT_PLAIN);
		},
		30_000,
	);

	test("the check in the editor says the same, and Compose reads nothing", async () => {
		const row = await make("editor");
		link(join(dirOf(row), ".env"), outside());
		configs = 0;
		const { text } = await h.service.composeGet("editor");
		const check = await h.service.validate({ name: "editor", text });
		expect(check.ok).toBe(false);
		expect(check.issues.map((i) => i.message)).toEqual([
			expect.stringContaining("neod does not read .env"),
		]);
		expect(configs).toBe(0);
	});

	test("the variables of such a .env are not listed", async () => {
		const row = await make("listed");
		link(join(dirOf(row), ".env"), outside(`PLAIN=${SECRET}\n`));
		const summary = await h.service.env.list("listed");
		expect(JSON.stringify(summary)).not.toContain(SECRET);
	});
});

describe("ordinary stacks stay as they were", () => {
	const COMPOSE = `include:
  - sub/more.yaml
  - path: other/compose.yaml
    env_file: other/values.env
services:
  web:
    image: busybox:1.36
    command: sleep 3600
    env_file:
      - app.env
      - linked.env
      - path: not-there.env
        required: false
  worker:
    image: busybox:1.36
    extends:
      file: ./sub/base.yaml
      service: base
`;

	test("relative env_file, include, extends and links inside the folder are accepted", async () => {
		const row = await make("ordinary", COMPOSE);
		const dir = dirOf(row);
		write(join(dir, "app.env"), "A=1\n");
		write(join(dir, "conf/real.env"), "B=2\n");
		link(join(dir, "linked.env"), "conf/real.env");
		link(join(dir, ".env"), join(dir, "conf/real.env"));
		write(join(dir, "sub/more.yaml"), "services: {}\n");
		write(join(dir, "sub/.env"), "C=3\n");
		write(
			join(dir, "sub/base.yaml"),
			"services:\n  base:\n    image: busybox:1.36\n    env_file: ../app.env\n",
		);
		write(join(dir, "other/compose.yaml"), "services: {}\n");
		write(join(dir, "other/values.env"), "D=4\n");
		const done = await deploy(row);
		expect(done.note).toBe("");
		expect(done.result).toBe("succeeded");
	});

	test("a link into the home folder is followed for a stack that was typed in", async () => {
		const row = await make("homely");
		write(join(home, "apps/homely.env"), "A=from-home\n");
		link(join(dirOf(row), ".env"), join(home, "apps/homely.env"));
		expect((await deploy(row)).result).toBe("succeeded");
		expect(readFileSync(h.service.layoutOf(row).frozenEnv, "utf8")).toBe(
			"A=from-home\n",
		);
		// (also for the view of what gets deployed)
		expect(existsSync(h.service.layoutOf(row).deployed)).toBe(true);
	});
});

describe("a stack made from a folder", () => {
	async function made(name: string) {
		const path = join(h.dirs.base, name);
		write(join(path, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput(name, {
				source: { kind: "directory", path, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		return { row: h.service.store.byName(name) as StackRow, path };
	}

	test("whose compose.yaml became a link to elsewhere is neither shown nor deployed, and still runs and stops", async () => {
		const { row, path } = await made("folder");
		expect((await deploy(row)).result).toBe("succeeded");
		link(
			join(path, "compose.yaml"),
			outside(`services:\n  x:\n    image: ${SECRET}\n`, "other.yaml"),
		);
		const sentence = "neod does not read compose.yaml: it is a link";
		await expect(h.service.composeGet("folder")).rejects.toThrow(sentence);
		await expect(deploy(row)).rejects.toThrow(sentence);
		const detail = await h.service.get("folder");
		expect(JSON.stringify(detail)).not.toContain(SECRET);
		expect(await h.service.draftWaiting("folder")).toBe(false);
		expect((await action(row, "stop"))?.state).toBe("succeeded");
		expect(await states("folder")).toEqual(["exited"]);
	});

	test("whose compose.yaml is too large to read as a compose file is neither shown nor deployed", async () => {
		const { row, path } = await made("large");
		write(
			join(path, "compose.yaml"),
			`${SIMPLE_COMPOSE}# ${"x".repeat(512 * 1024)}\n`,
		);
		const sentence =
			"neod does not read compose.yaml: it is larger than 512 kB";
		await expect(h.service.composeGet("large")).rejects.toThrow(sentence);
		await expect(deploy(row)).rejects.toThrow(sentence);
	});

	test("whose compose.yaml is a pipe is stopped and removed without waiting for it", async () => {
		const { row, path } = await made("piped");
		expect((await deploy(row)).result).toBe("succeeded");
		pipeAt(join(path, "compose.yaml"));
		const started = Date.now();
		expect((await action(row, "stop"))?.state).toBe("succeeded");
		const { jobId } = await h.service.delete({
			name: "piped",
			confirm: "piped",
			opId: opId(),
			removeVolumes: false,
			removeProjectDir: false,
		});
		await h.jobs.ended(jobId);
		expect(h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(await states("piped")).toEqual([]);
		expect(Date.now() - started).toBeLessThan(3000);
	}, 30_000);

	test("without a frozen model is acted on by its containers, and Compose does not read the folder", async () => {
		const { row, path } = await made("unfrozen");
		expect((await deploy(row)).result).toBe("succeeded");
		rmSync(h.service.layoutOf(row).frozen);
		link(join(path, "compose.yaml"), outside(`${SECRET}: [`, "broken.yaml"));
		await expect(h.service.project("unfrozen")).rejects.toThrow(
			"neod does not read compose.yaml",
		);
		for (const [verb, state] of [
			["stop", ["exited"]],
			["start", ["running"]],
			["down", []],
		] as const) {
			const job = await action(row, verb);
			expect(job?.state).toBe("succeeded");
			expect(await states("unfrozen")).toEqual(state);
		}
		const up = await action(row, "up");
		expect(up?.state).toBe("failed");
		expect(up?.message).toContain("neod does not read compose.yaml");
	});
});

describe("a seccomp profile file", () => {
	const COMPOSE = `${SIMPLE_COMPOSE}    security_opt:\n      - seccomp:profile.json\n`;
	const APPROVED = '{"defaultAction":"SCMP_ACT_ERRNO"}';
	const WIDER = '{"defaultAction":"SCMP_ACT_ALLOW"}';
	const RISK: RiskCode = "security_opt_unconfined";

	const used = (row: StackRow): string => {
		const model = JSON.parse(
			readFileSync(h.service.layoutOf(row).frozen, "utf8"),
		);
		return (model.services.web.security_opt[0] as string).replace(
			/^seccomp[:=]/,
			"",
		);
	};

	test("is used as it was approved, also at an up after a down; a change asks again", async () => {
		const row = await make("confined", COMPOSE);
		write(join(dirOf(row), "profile.json"), APPROVED);
		const first = await deploy(row, {
			acknowledge: [RISK],
			shown: await shownBy(h.service, "confined"),
		});
		expect(first.note).toBe("");
		const copy = used(row);
		expect(copy.startsWith(`${h.service.layoutOf(row).neoDir}/`)).toBe(true);
		expect(readFileSync(copy, "utf8")).toBe(APPROVED);

		// unchanged: nothing to tick, the same copy
		expect((await deploy(row)).result).toBe("succeeded");
		expect(used(row)).toBe(copy);

		write(join(dirOf(row), "profile.json"), WIDER);
		expect((await action(row, "down"))?.state).toBe("succeeded");
		expect((await action(row, "up"))?.state).toBe("succeeded");
		expect(used(row)).toBe(copy);
		expect(readFileSync(copy, "utf8")).toBe(APPROVED);

		const again = await deploy(row);
		expect(again.result).toBe("needs-approval");
		expect(again.note).toContain(RISK);
	});

	// (Compose takes every value but exactly `unconfined` and `builtin` for the name of a file)
	test.each(["{p.json", "BUILTIN", "Unconfined"])(
		"of the name %s is judged and kept as every other",
		async (name) => {
			const row = await make(
				"named",
				`${SIMPLE_COMPOSE}    security_opt:\n      - "seccomp:${name}"\n`,
			);
			write(join(dirOf(row), name), APPROVED);
			const first = await deploy(row, {
				acknowledge: [RISK],
				shown: await shownBy(h.service, "named"),
			});
			expect(first.note).toBe("");
			expect(used(row).startsWith(`${h.service.layoutOf(row).neoDir}/`)).toBe(
				true,
			);
			write(join(dirOf(row), name), WIDER);
			const again = await deploy(row);
			expect(again.result).toBe("needs-approval");
		},
	);

	test.each([
		[`seccomp=${WIDER}`, "is not something Compose takes"],
		["seccomp:~/p.json", "starts with ~"],
	])("written as %s is refused", async (opt, why) => {
		const row = await make(
			"written",
			`${SIMPLE_COMPOSE}    security_opt:\n      - '${opt}'\n`,
		);
		write(join(dirOf(row), "~/p.json"), APPROVED);
		const done = await deploy(row, { acknowledge: [RISK] });
		expect(done.result).toBe("failed");
		expect(done.note).toContain(why);
	});

	test("that is a link to elsewhere is refused", async () => {
		const row = await make("linked", COMPOSE);
		link(join(dirOf(row), "profile.json"), outside(APPROVED, "p.json"));
		const done = await deploy(row, { acknowledge: [RISK] });
		expect(done.result).toBe("failed");
		expect(done.note).toContain("neod does not read profile.json");
	});
});
