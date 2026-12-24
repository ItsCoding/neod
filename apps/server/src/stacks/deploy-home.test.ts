// A stack that binds a subfolder of the login user's home folder, through the real deploy: the server looks at the home paths
// with the file helper (on a temp root where /home/user is the home), the job (which cannot see /home) goes by that look.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RiskCode } from "@neo/shared";
import { riskDetail } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stackMount } from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { HomeTargets } from "../storage/home-targets.js";
import { HomeBinds } from "./home-binds.js";
import { panelHomeVerdict } from "./mounts.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

const HOME = "/home/user";
let root = "";
let h: StackHarness;
const inRoot = (path: string) => join(root, path);

/**
 * `down`: the file helper does not answer when asked for the home folder (not up yet, restarting); a number: it answers that
 * many times and then fails (it drops during the deploy's own check).
 */
function binds(home = HOME, down: boolean | number = false) {
	let asked = 0;
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	return new HomeBinds({
		targets: new HomeTargets({
			files: {
				home: async () => {
					asked += 1;
					if (down === true || (typeof down === "number" && asked > down))
						throw new Error("the file helper is not up");
					return {
						home,
						user: "tester",
						uid: 1000,
						gid: 1001,
						maxUploadBytes: 1,
						places: [],
					};
				},
				stat: service.stat.bind(service),
				create: service.create.bind(service),
				statfs: service.statfs.bind(service),
				list: service.list.bind(service),
			},
		}),
	});
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-deploy-home-")));
	for (const dir of [
		"home/user/Pictures",
		"home/user/Pictures/.thumbs",
		"home/user/.ssh",
		"home/other/Pictures",
		"etc",
	])
		mkdirSync(inRoot(dir), { recursive: true });
	symlinkSync(inRoot("etc"), inRoot("home/user/Pictures/x"));
	h = stackHarness({ homeBinds: binds() });
});
afterEach(async () => {
	await h.close();
	rmSync(root, { recursive: true, force: true });
});

const compose = (...sources: string[]) =>
	`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n${sources
		.map((s, i) => `      - ${s}:/d${i}\n`)
		.join("")}`;

async function make(name: string, text: string): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose: text }));
	return h.service.store.byName(name) as StackRow;
}

async function deploy(name: string, acknowledge: RiskCode[]) {
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge,
		shown: await shownBy(h.service, name),
	});
	await h.jobs.ended(result.jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(result.jobId)?.target ?? ""),
		"the stack to be idle",
	);
	return { jobId: result.jobId, view: h.jobs.get(result.jobId) };
}

describe("a compose file that binds a folder of the home", () => {
	test("is deployed with the owner's word, flagged as the home folder, and the bind never makes the folder", async () => {
		const row = await make("pics", compose(`${HOME}/Pictures`));
		const { view } = await deploy("pics", ["bind_outside_roots"]);
		expect(view?.state).toBe("succeeded");
		expect(h.service.store.revision(row.id, 1)?.riskKeys).toContain(
			`bind_outside_roots|web|${riskDetail(`${HOME}/Pictures`, { level: "write" })}`,
		);
		const override = readFileSync(h.service.layoutOf(row).override, "utf8");
		expect(override).toContain(`source: ${HOME}/Pictures`);
		expect(override).toContain("create_host_path: false");
	});

	test("without the owner's word it is not deployed: every home bind is a finding", async () => {
		await make("quiet", compose(`${HOME}/Pictures`));
		const { view } = await deploy("quiet", []);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/bind_outside_roots/);
	});

	test.each([
		["the home folder itself", HOME, /home folder itself/],
		["a dot folder", `${HOME}/.ssh`, /dot/],
		["a dot folder below an allowed folder", `${HOME}/Pictures/.thumbs`, /dot/],
		["a dot folder reached through `..`", `${HOME}/Pictures/../.ssh`, /dot/],
		["a link inside an allowed folder", `${HOME}/Pictures/x`, /link/],
		["a path below a link", `${HOME}/Pictures/x/passwd`, /link/],
		["another user's home", "/home/other/Pictures", /another/],
		[
			"a folder that is not there (Docker would make it for root)",
			`${HOME}/Music`,
			/not there/,
		],
	])("is refused, and nothing is started: %s", async (_why, source, reason) => {
		const row = await make("refused", compose(source));
		const { view } = await deploy("refused", ["bind_outside_roots"]);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(reason);
		expect(view?.steps[1]?.state).toBe("failed");
		expect(existsSync(h.service.layoutOf(row).override)).toBe(false);
		expect(await h.host.docker.containers({ project: "refused" })).toEqual([]);
	});

	test("a path through `..` that ends in an allowed folder is deployed as that folder", async () => {
		await make("dots", compose(`${HOME}/Pictures/../Pictures`));
		const { view } = await deploy("dots", ["bind_outside_roots"]);
		expect(view?.state).toBe("succeeded");
	});

	describe("through a link from outside /home", () => {
		const link = (name: string, target: string) => {
			symlinkSync(target, inRoot(name));
			return inRoot(name);
		};

		test("a link to a subfolder of the home is deployed as a home bind", async () => {
			await make("linkok", compose(link("to-pics", `${HOME}/Pictures`)));
			const { view } = await deploy("linkok", ["bind_outside_roots"]);
			expect(view?.state).toBe("succeeded");
		});

		test.each([
			["the home itself", HOME, /home folder itself/],
			["a dot folder", `${HOME}/.ssh`, /dot/],
			["another user's home", "/home/other/Pictures", /another/],
		])(
			"a link to %s is refused, not an acknowledgement",
			async (_why, target, reason) => {
				await make("linkbad", compose(link("to-x", target)));
				const { view } = await deploy("linkbad", ["bind_outside_roots"]);
				expect(view?.state).toBe("failed");
				expect(view?.message).toMatch(reason);
				expect(await h.host.docker.containers({ project: "linkbad" })).toEqual(
					[],
				);
			},
		);

		test("a path below a link to the home that names a dot folder is refused", async () => {
			link("to-home", HOME);
			await make("linkbad2", compose(`${inRoot("to-home")}/.ssh`));
			const { view } = await deploy("linkbad2", ["bind_outside_roots"]);
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(/dot/);
		});

		test.each([
			["a subfolder", `${HOME}/Pictures`],
			["the home itself", HOME],
			["a dot folder", `${HOME}/.ssh`],
		])(
			"with the file helper down, a link to %s is refused",
			async (_why, target) => {
				await h.close();
				h = stackHarness({ homeBinds: binds(HOME, true) });
				await make("linkdown", compose(link("to-y", target)));
				const { view } = await deploy("linkdown", ["bind_outside_roots"]);
				expect(view?.state).toBe("failed");
				expect(view?.message).toMatch(/cannot be looked at/);
				expect(await h.host.docker.containers({ project: "linkdown" })).toEqual(
					[],
				);
			},
		);

		test("with the file helper down, a link that leads elsewhere deploys as before", async () => {
			await h.close();
			h = stackHarness({ homeBinds: binds(HOME, true) });
			await make("linkelse", compose(link("to-srv", "/srv/data/media")));
			const { view } = await deploy("linkelse", ["bind_outside_roots"]);
			expect(view?.state).toBe("succeeded");
		});
	});

	test("the preview says the same before anything is deployed", async () => {
		const check = await h.service.validate({
			name: "preview",
			text: compose(`${HOME}/.ssh`, `${HOME}/Music`),
		});
		expect(check.ok).toBe(false);
		expect(check.issues.map((i) => `${i.severity} ${i.message}`)).toEqual([
			expect.stringMatching(/^error .*not allowed: .*dot/),
			// a folder that is not there yet is only a warning here: the App Store makes it before the deploy
			expect.stringMatching(/^warning .*not there/),
		]);
	});
});

describe("a panel mount in the home", () => {
	const mount = (row: StackRow, source: string) =>
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/lib",
				kind: "bind",
				source,
				readOnly: false,
			})
			.run();

	test("is deployed with create_host_path false", async () => {
		const row = await make("panel", compose());
		mount(row, `${HOME}/Pictures`);
		const { view } = await deploy("panel", ["bind_outside_roots"]);
		expect(view?.state).toBe("succeeded");
		expect(readFileSync(h.service.layoutOf(row).override, "utf8")).toContain(
			"create_host_path: false",
		);
	});

	test.each([
		["a link", `${HOME}/Pictures/x`, /link/],
		["a dot folder", `${HOME}/.ssh`, /dot/],
		["the home itself", HOME, /home folder itself/],
		["another user's home", "/home/other/Pictures", /another/],
	])("that became %s stops the deploy", async (_why, source, reason) => {
		const row = await make("panelbad", compose());
		mount(row, source);
		const { view } = await deploy("panelbad", ["bind_outside_roots"]);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(reason);
		expect(await h.host.docker.containers({ project: "panelbad" })).toEqual([]);
	});
});

describe("without a home folder to judge by", () => {
	test("the mock host's `/` is no home folder (the file helper answered): a /home bind is flagged as before, nothing is looked at", async () => {
		await h.close();
		h = stackHarness({ homeBinds: binds("/") });
		const row = await make("nohome", compose("/home/user/Pictures"));
		const { view } = await deploy("nohome", ["bind_outside_roots"]);
		expect(view?.state).toBe("succeeded");
		expect(h.service.store.revision(row.id, 1)?.riskKeys.join(" ")).toContain(
			"bind_outside_roots|web|",
		);
	});

	test.each([
		["a folder of the home", "/home/user/Pictures"],
		["the home itself", "/home/user"],
		["a dot folder", "/home/user/.ssh"],
		["another user's home", "/home/other/Pictures"],
	])(
		"the file helper is down: %s in a compose bind is refused, not left to an acknowledgement",
		async (_why, source) => {
			await h.close();
			h = stackHarness({ homeBinds: binds(HOME, true) });
			await make("down", compose(source));
			const { view } = await deploy("down", ["bind_outside_roots"]);
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(
				/refused: .*home folder, which cannot be looked at/,
			);
			expect(await h.host.docker.containers({ project: "down" })).toEqual([]);
			expect(h.service.store.byName("down")?.deployedRev ?? null).toBeNull();
		},
	);

	test("the file helper is down: a /home path of an unacknowledged bind says the same, not 'outside the project folder'", async () => {
		await h.close();
		h = stackHarness({ homeBinds: binds(HOME, true) });
		await make("down2", compose("/home/user/.ssh"));
		const { view } = await deploy("down2", []);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/cannot be looked at/);
	});

	test.each([
		["a dot folder", "/home/user/.ssh"],
		["the home itself", "/home/user"],
	])(
		"the file helper answers the first look and then fails: %s in a compose bind is refused, not read as 'no home folder'",
		async (_why, source) => {
			await h.close();
			h = stackHarness({ homeBinds: binds(HOME, 1) });
			await make("drops", compose(source));
			const { view } = await deploy("drops", ["bind_outside_roots"]);
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(/refused: /);
			expect(view?.message).not.toMatch(/^bind_outside_roots/);
			expect(await h.host.docker.containers({ project: "drops" })).toEqual([]);
			expect(h.service.store.byName("drops")?.deployedRev ?? null).toBeNull();
		},
	);

	test("the file helper is down: a stored panel mount in /home is refused too", async () => {
		await h.close();
		h = stackHarness({ homeBinds: binds(HOME, true) });
		const row = await make("down3", compose());
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/lib",
				kind: "bind",
				source: "/home/user/Pictures",
				readOnly: false,
			})
			.run();
		const { view } = await deploy("down3", ["bind_outside_roots"]);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/cannot be looked at/);
	});

	test("the file helper is down: a bind outside /home and a stack with no bind deploy as before", async () => {
		await h.close();
		h = stackHarness({ homeBinds: binds(HOME, true) });
		await make("down4", compose());
		expect((await deploy("down4", [])).view?.state).toBe("succeeded");
		await make("down5", compose("/srv/data/media"));
		const { view } = await deploy("down5", ["bind_outside_roots"]);
		expect(view?.state).toBe("succeeded");
	});

	test("a stored panel mount in /home is refused by the job: nobody can say it is safe", async () => {
		await h.close();
		h = stackHarness();
		const row = await make("nohome2", compose());
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/lib",
				kind: "bind",
				source: "/home/user/Pictures",
				readOnly: false,
			})
			.run();
		const { view } = await deploy("nohome2", ["bind_outside_roots"]);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/home folder, which cannot be looked at/);
	});
});

describe("panelHomeVerdict", () => {
	const report = {
		folder: HOME,
		verdicts: {
			[`${HOME}/Pictures`]: { problem: null, exists: true },
			[`${HOME}/Link`]: { problem: "a link is in the way", exists: false },
		},
	};
	test("null for a path outside the home, ok for a verdict without a problem, a reason otherwise", () => {
		expect(panelHomeVerdict("/srv/data", report)).toBeNull();
		expect(panelHomeVerdict(`${HOME}/Pictures/`, report)).toBe("ok");
		expect(panelHomeVerdict(`${HOME}/Link`, report)).toMatch(
			/a link is in the way/,
		);
		expect(panelHomeVerdict(`${HOME}/Other`, report)).toMatch(/not looked at/);
		expect(panelHomeVerdict("/home/other/x", report)).toMatch(/not looked at/);
	});
	test("without a report only /home paths are judged, and refused", () => {
		expect(panelHomeVerdict("/srv/data", null)).toBeNull();
		expect(panelHomeVerdict("/home/user/Pictures", undefined)).toMatch(
			/cannot be looked at/,
		);
	});
});
