// The compose analysis of a bind in the login user's home folder: judged by the verdicts the server got from the file helper.
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { analyzeCompose, homeDownIssues } from "./analyze.js";
import type { HomeReport } from "./home-binds.js";

const DIR = "/srv/stacks/photos";
const HOME = "/home/user";
const model = (...sources: string[]): ComposeModel => ({
	services: {
		web: {
			image: "busybox:1.37",
			volumes: sources.map((source, i) => ({
				type: "bind",
				source,
				target: `/d${i}`,
			})),
		},
	},
});
const run = (m: ComposeModel, home?: HomeReport | null, strict = false) =>
	analyzeCompose(m, {
		projectDir: DIR,
		nasMounts: [],
		warnings: [],
		rawModel: m,
		home,
		strictHome: strict,
	});
const ok = { problem: null, exists: true };
const report = (verdicts: HomeReport["verdicts"]): HomeReport => ({
	folder: HOME,
	verdicts,
});

describe("analyzeCompose with a home folder report", () => {
	test("an allowed folder passes, is flagged as the owner's home folder and is listed as there", () => {
		const check = run(
			model(`${HOME}/Pictures`),
			report({ [`${HOME}/Pictures`]: ok }),
		);
		expect(check.ok).toBe(true);
		expect(check.issues).toEqual([]);
		expect(check.flags.map((f) => f.message)).toEqual([
			`uses your home folder: ${HOME}/Pictures`,
		]);
		expect(check.risks).toEqual(["bind_outside_roots"]);
		expect(check.services[0]?.mounts[0]).toMatchObject({
			source: `${HOME}/Pictures`,
			exists: true,
		});
	});

	test("a refused folder (dot folder, link, home itself, another home) is an error with the reason", () => {
		const verdicts = {
			[`${HOME}/.ssh`]: { problem: "a dot folder is not used", exists: false },
			[`${HOME}/Pictures/x`]: {
				problem: "A link is in the way, so the folder is not used",
				exists: false,
			},
			[HOME]: {
				problem: "the home folder itself cannot be used",
				exists: true,
			},
			"/home/other/x": { problem: "not your home", exists: false },
		};
		const check = run(
			model(`${HOME}/.ssh`, `${HOME}/Pictures/x`, HOME, "/home/other/x"),
			report(verdicts),
		);
		expect(check.ok).toBe(false);
		const errors = check.issues.filter((i) => i.code === "refused-path");
		expect(errors).toHaveLength(4);
		expect(errors.every((i) => i.severity === "error")).toBe(true);
		expect(errors.map((i) => i.message).join("\n")).toContain(
			"A link is in the way",
		);
	});

	test("a path nobody looked at is refused, never let through", () => {
		const check = run(model(`${HOME}/Pictures`), report({}));
		expect(check.ok).toBe(false);
		expect(check.issues[0]?.message).toContain("was not looked at");
		// a git stack's own file is read inside the deploy: the text says what to do instead
		expect(check.issues[0]?.message).toContain("panel mount");
	});

	test("a `..` path is read as Docker reads it: the verdict of the resolved folder counts", () => {
		const m = model(`${HOME}/Pictures/../.ssh`);
		expect(run(m, report({ [`${HOME}/Pictures`]: ok })).ok).toBe(false);
		const refused = run(
			m,
			report({ [`${HOME}/.ssh`]: { problem: "a dot folder", exists: false } }),
		);
		expect(refused.ok).toBe(false);
		expect(refused.issues[0]?.message).toContain("a dot folder");
	});

	test("a folder that is not there is a warning in the preview and an error in the deploy", () => {
		const m = model(`${HOME}/Music`);
		const missing = report({
			[`${HOME}/Music`]: { problem: null, exists: false },
		});
		const preview = run(m, missing, false);
		expect(preview.ok).toBe(true);
		expect(preview.issues).toMatchObject([
			{ severity: "warning", code: "refused-path" },
		]);
		const deploy = run(m, missing, true);
		expect(deploy.ok).toBe(false);
		expect(deploy.issues[0]?.message).toContain("is not there");
	});

	test("binds outside the home are not asked about", () => {
		const check = run(model("/srv/data/photos"), report({}));
		expect(check.ok).toBe(true);
		expect(check.issues).toEqual([]);
	});

	describe("a bind outside /home that is a link into it", () => {
		let dir = "";
		beforeEach(() => {
			dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-analyze-home-")));
			// the targets do not exist for this process (/home is shut out for neod): the link is followed by hand
			symlinkSync(HOME, join(dir, "home-link"));
			symlinkSync(`${HOME}/.ssh`, join(dir, "dot-link"));
			symlinkSync(`${HOME}/Pictures`, join(dir, "pics-link"));
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));
		const dirs = () => ({ root: DIR, base: DIR });

		test("is judged by its real path: the verdict of the home folder's subfolder lets it pass", () => {
			const m = model(join(dir, "pics-link"));
			const check = run(m, report({ [`${HOME}/Pictures`]: ok }));
			expect(check.issues).toEqual([]);
			expect(check.ok).toBe(true);
		});

		test.each([
			["the home folder itself", "home-link", /home folder itself/],
			["a dot folder", "dot-link", /dot folder/],
			["a path below the link to the home", "home-link/.ssh", /dot folder/],
		])(
			"is refused with the verdict of the real path: %s",
			(_why, link, reason) => {
				const verdicts = {
					[HOME]: {
						problem: "the home folder itself cannot be used",
						exists: true,
					},
					[`${HOME}/.ssh`]: {
						problem: "a dot folder is not used",
						exists: false,
					},
				};
				const check = run(model(join(dir, link)), report(verdicts));
				expect(check.ok).toBe(false);
				expect(check.issues[0]).toMatchObject({ code: "refused-path" });
				expect(check.issues[0]?.message).toMatch(reason);
				expect(check.issues[0]?.message).toContain("a link to /home/user");
			},
		);

		test("is not looked at: refused, not let through", () => {
			const check = run(model(join(dir, "pics-link")), report({}));
			expect(check.ok).toBe(false);
			expect(check.issues[0]?.message).toContain("was not looked at");
		});

		test("with no home folder known (the file helper is down) every one is refused", () => {
			const issues = homeDownIssues(
				model(
					join(dir, "pics-link"),
					join(dir, "home-link"),
					join(dir, "dot-link"),
					"/srv/data/photos",
				),
				dirs(),
			);
			expect(issues).toHaveLength(3);
			expect(issues.every((i) => i.severity === "error")).toBe(true);
			expect(issues.every((i) => i.code === "refused-path")).toBe(true);
		});

		test("a link that leads somewhere else is no home bind", () => {
			symlinkSync("/srv/data", join(dir, "srv-link"));
			expect(homeDownIssues(model(join(dir, "srv-link")), dirs())).toEqual([]);
			expect(run(model(join(dir, "srv-link")), report({})).issues).toEqual([]);
		});
	});

	test("without a report nothing changes: the bind is flagged as outside the roots", () => {
		const check = run(model(`${HOME}/Pictures`));
		expect(check.ok).toBe(true);
		expect(check.flags[0]?.message).toContain(
			"from outside the project folder",
		);
	});
});
