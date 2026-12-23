import type { ComposeCheck } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { composeCheck } from "../test-fixtures";
import {
	buildCreateInput,
	initialState,
	newRow,
	parseEnvText,
	splitTarget,
	type WizardState,
} from "./state";
import {
	gitUrlError,
	missingVariables,
	nameError,
	reviewChecks,
	validateStep,
} from "./validate";

const check = composeCheck;

const ctx = (over: Partial<Parameters<typeof validateStep>[2]> = {}) => ({
	check: check(),
	existing: ["jellyfin"],
	taken: [],
	...over,
});

const state = (over: Partial<WizardState> = {}): WizardState => ({
	...initialState(),
	...over,
});

describe("names and urls", () => {
	it("accepts good names and says why not for the others", () => {
		expect(nameError("", [])).toBeNull();
		expect(nameError("my-app", [])).toBeNull();
		expect(nameError("My App", [])).toMatch(/lowercase/);
		expect(nameError("jellyfin", ["jellyfin"])).toMatch(/already exists/);
	});

	// M-7: a new stack cannot take the name of a page of the Docker section
	it("refuses the names of the Docker section's pages for a new stack", () => {
		for (const name of ["images", "containers", "volumes", "networks", "new"])
			expect(nameError(name, []), name).toMatch(/page of the Docker section/);
	});

	it("checks git urls", () => {
		expect(gitUrlError("")).toBeNull();
		expect(gitUrlError("https://github.com/o/r.git")).toBeNull();
		expect(gitUrlError("git@github.com:o/r.git")).toBeNull();
		expect(gitUrlError("not a url")).toMatch(/Use https/);
	});
});

describe("validateStep", () => {
	it("step 0 needs a compose file, a directory with one, or a tested repository", () => {
		expect(validateStep(0, state({ text: "  " }), ctx())).toMatch(
			/Write or paste/,
		);
		expect(validateStep(0, state(), ctx())).toBe(true);
		expect(
			validateStep(
				0,
				state(),
				ctx({
					check: check({
						issues: [
							{
								severity: "error",
								code: "syntax",
								service: null,
								message: "bad",
								line: 3,
							},
						],
					}),
				}),
			),
		).toMatch(/Fix 1 error.*Line 3: bad/);
		expect(validateStep(0, state({ src: "dir" }), ctx())).toMatch(
			/Choose a directory/,
		);
		expect(
			validateStep(0, state({ src: "dir", dir: "/srv/a" }), ctx()),
		).toMatch(/No compose file found/);
		expect(
			validateStep(
				0,
				state({ src: "dir", dir: "/srv/a", composeFile: "compose.yaml" }),
				ctx(),
			),
		).toBe(true);
		const git = state({ src: "git" });
		expect(validateStep(0, git, ctx())).toMatch(/Enter the repository URL/);
		git.git = { ...git.git, url: "https://github.com/o/r.git" };
		expect(validateStep(0, git, ctx())).toMatch(/Test access/);
		git.git = { ...git.git, test: { state: "ok", head: "abc" } };
		expect(validateStep(0, git, ctx())).toBe(true);
	});

	it("step 1 needs a free name", () => {
		expect(validateStep(1, state(), ctx())).toMatch(/Give the stack a name/);
		expect(validateStep(1, state({ name: "jellyfin" }), ctx())).toMatch(
			/already/,
		);
		expect(validateStep(1, state({ name: "paperless" }), ctx())).toBe(true);
	});

	it("step 2 wants required variables, secret values and unique keys", () => {
		const needs = ctx({
			check: check({
				variables: [
					{
						name: "DB_PASS",
						hasDefault: false,
						required: true,
						usedBy: ["web"],
					},
				],
			}),
		});
		expect(validateStep(2, state(), needs)).toMatch(/Set DB_PASS/);
		const rows = [newRow({ key: "DB_PASS", kind: "secret" })];
		expect(validateStep(2, state({ env: rows }), needs)).toMatch(
			/secret DB_PASS is empty/,
		);
		const filled = [newRow({ key: "DB_PASS", kind: "secret", value: "x" })];
		expect(validateStep(2, state({ env: filled }), needs)).toBe(true);
		const twice = [
			newRow({ key: "A", value: "1" }),
			newRow({ key: "A", value: "2" }),
		];
		expect(validateStep(2, state({ env: twice }), ctx())).toMatch(
			/listed twice/,
		);
		expect(
			validateStep(2, state({ env: [newRow({ value: "orphan" })] }), ctx()),
		).toMatch(/no name/);
		expect(missingVariables(null, [])).toEqual([]);
	});

	it("step 3 checks the route only when publishing", () => {
		expect(validateStep(3, state(), ctx())).toBe(true);
		const pub = (over: Partial<WizardState["pub"]> = {}) =>
			state({
				publish: true,
				pub: {
					label: "app",
					zone: "example.org",
					target: "web:80",
					access: "access",
					emails: ["me@example.org"],
					...over,
				},
			});
		expect(validateStep(3, pub(), ctx())).toBe(true);
		expect(validateStep(3, pub({ target: "" }), ctx())).toMatch(/No service/);
		expect(validateStep(3, pub({ label: "-bad" }), ctx())).toMatch(/hostname/);
		expect(validateStep(3, pub({ zone: "" }), ctx())).toMatch(/zone/);
		expect(validateStep(3, pub(), ctx({ taken: ["app.example.org"] }))).toMatch(
			/already routed/,
		);
		expect(validateStep(3, pub({ emails: [] }), ctx())).toMatch(/e-mail/);
		expect(validateStep(3, pub({ access: "public", emails: [] }), ctx())).toBe(
			true,
		);
	});

	it("step 4 needs every check and every risk acknowledged", () => {
		const ok = state({ name: "paperless" });
		expect(validateStep(4, ok, ctx())).toBe(true);
		expect(validateStep(4, state(), ctx())).toMatch(/Resolve/);
		const risky = ctx({ check: check({ risks: ["privileged"] }) });
		expect(validateStep(4, ok, risky)).toMatch(/Resolve/);
		expect(reviewChecks(ok, risky).some((c) => !c.ok)).toBe(true);
		expect(
			validateStep(4, { ...ok, acknowledged: ["privileged"] }, risky),
		).toBe(true);
	});
});

describe("state helpers", () => {
	it("splits service:port targets", () => {
		expect(splitTarget("web:80")).toEqual({ service: "web", port: 80 });
		expect(splitTarget("")).toBeNull();
		expect(splitTarget("web:x")).toBeNull();
	});

	it("parses env text, drops invalid names and marks secrets by name", () => {
		const rows = parseEnvText(
			"# c\nA=1\nexport B=\"two\"\nDB_PASSWORD='s3'\n1BAD=x\nno equals",
			true,
		);
		expect(rows.map((r) => [r.key, r.value, r.kind])).toEqual([
			["A", "1", "plain"],
			["B", "two", "plain"],
			["DB_PASSWORD", "s3", "secret"],
		]);
		expect(parseEnvText("DB_PASSWORD=x", false)[0]?.kind).toBe("plain");
	});

	it("builds the create input for an inline stack", () => {
		const s = state({
			name: "paperless",
			tags: ["docs"],
			env: [newRow({ key: "A", value: "1" }), newRow()],
			internal: { on: true, target: "web:80" },
			publish: true,
			pub: {
				label: "docs",
				zone: "example.org",
				target: "web:80",
				access: "access",
				emails: ["me@example.org"],
			},
		});
		const input = buildCreateInput(s, "op-1");
		expect(input).toMatchObject({
			opId: "op-1",
			name: "paperless",
			source: { kind: "inline" },
			compose: s.text,
			tags: ["docs"],
			env: [{ key: "A", kind: "plain", value: "1" }],
			internal: { service: "web", port: 80 },
			publicHostname: {
				label: "docs",
				zone: "example.org",
				service: "web",
				port: 80,
				access: { mode: "access", emails: ["me@example.org"] },
			},
			deploy: true,
		});
	});

	it("leaves compose out for directories and gives null for an unfinished source", () => {
		const dir = buildCreateInput(
			state({
				src: "dir",
				dir: "/srv/a",
				composeFile: "compose.yaml",
				name: "a1",
			}),
			"op",
		);
		expect(dir?.source).toEqual({
			kind: "directory",
			path: "/srv/a",
			composeFile: "compose.yaml",
		});
		expect(dir && "compose" in dir).toBe(false);
		expect(buildCreateInput(state({ src: "dir" }), "op")).toBeNull();
		expect(buildCreateInput(state({ src: "git" }), "op")).toBeNull();
	});

	it("sends the ticks of Review for a pasted file, with what was shown, and for no other source", () => {
		const shown = check({
			risks: ["privileged", "published_ports"],
			riskKeys: ["privileged|web|true"],
		});
		const ticked: WizardState["acknowledged"] = [
			"privileged",
			// a tick left from a file that was shown before: this one does not ask for it
			"network_mode_host",
		];
		expect(
			buildCreateInput(
				state({ name: "a1", acknowledged: ticked }),
				"op",
				shown,
			)?.review,
		).toEqual({
			acknowledge: ["privileged"],
			riskKeys: ["privileged|web|true"],
		});
		// no check, nothing was shown: nothing is ticked
		expect(
			buildCreateInput(state({ name: "a1", acknowledged: ticked }), "op")
				?.review,
		).toEqual({ acknowledge: [], riskKeys: [] });
		const dir = state({
			src: "dir",
			dir: "/srv/a",
			composeFile: "compose.yaml",
			acknowledged: ticked,
		});
		expect(buildCreateInput(dir, "op", shown)).not.toHaveProperty("review");
		const git = state({
			src: "git",
			git: { ...initialState().git, url: "git@example.com:user/app.git" },
			acknowledged: ticked,
		});
		expect(buildCreateInput(git, "op", shown)).not.toHaveProperty("review");
	});

	it("names the setup's deploy key for a git stack with one, and no key otherwise", () => {
		const git = {
			...initialState().git,
			url: "git@example.com:user/app.git",
		};
		const withKey = state({ src: "git", git, name: "app" });
		expect(buildCreateInput(withKey, "op")?.gitDraftId).toBe(git.draftId);
		const open = state({
			src: "git",
			git: { ...git, auth: "none" },
			name: "app",
		});
		expect(buildCreateInput(open, "op")).not.toHaveProperty("gitDraftId");
		expect(initialState().git.draftId).not.toBe(git.draftId);
	});
});
