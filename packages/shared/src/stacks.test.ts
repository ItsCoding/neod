import { describe, expect, test } from "vitest";
import { FILES } from "./files.js";
import {
	ComposePath,
	CreateStackInput,
	DOCKER_ROUTE_NAMES,
	FilesDiffInput,
	FilesRestorePlan,
	FilesStatus,
	GitRef,
	GitUrl,
	parseGitUrl,
	RESERVED_STACK_NAMES,
	Revision,
	ServiceName,
	STACK_FILES,
	StackFilePath,
	StackId,
	StackName,
	StackSettingsPatch,
	StackSource,
	tryParseGitUrl,
} from "./stacks.js";

const OP = "3f2b8c1e-6d3a-4c58-9a57-0d6b1d1c8e11";

describe("StackName", () => {
	test.each([
		"neo",
		"-a",
		"a_",
		"A",
		"a",
		"x".repeat(41),
		"a b",
		"a/b",
		"a.b",
		"-ab",
		"ab-",
		".images",
		...RESERVED_STACK_NAMES,
	])("rejects %j", (value) => {
		expect(StackName.safeParse(value).success).toBe(false);
	});
	test("the folder of the image projects is a reserved name", () => {
		expect(RESERVED_STACK_NAMES).toContain(".images");
	});
	test.each(["jellyfin", "paperless-ngx", "ab", "x".repeat(40), "a1-b2"])(
		"accepts %j",
		(value) => {
			expect(StackName.safeParse(value).success).toBe(true);
		},
	);
});

describe("StackId and ServiceName", () => {
	test("a StackId is 12 lower-case alphanumerics", () => {
		expect(StackId.safeParse("abcdef012345").success).toBe(true);
		expect(StackId.safeParse("ABCDEF012345").success).toBe(false);
		expect(StackId.safeParse("abcdef01234").success).toBe(false);
	});
	test.each(["-x", ".x", "a b", "a/b", "a$b", "a\nb", "x".repeat(64)])(
		"a ServiceName rejects %j",
		(value) => {
			expect(ServiceName.safeParse(value).success).toBe(false);
		},
	);
	test.each(["web", "db_1", "Web.api-2"])(
		"a ServiceName accepts %j",
		(value) => {
			expect(ServiceName.safeParse(value).success).toBe(true);
		},
	);
});

describe("parseGitUrl (D15)", () => {
	test("scp-like becomes ssh://", () => {
		expect(parseGitUrl("git@github.com:me/r.git")).toEqual({
			kind: "ssh",
			host: "github.com",
			port: null,
			path: "/me/r.git",
			normalised: "ssh://git@github.com/me/r.git",
		});
	});
	test("https keeps host, port and path", () => {
		expect(parseGitUrl("https://github.com/me/r").normalised).toBe(
			"https://github.com/me/r",
		);
		expect(parseGitUrl("https://git.example.net:8443/a/b.git")).toMatchObject({
			kind: "https",
			host: "git.example.net",
			port: 8443,
		});
		expect(parseGitUrl("ssh://git@host:2222/srv/git/r.git")).toMatchObject({
			kind: "ssh",
			port: 2222,
			normalised: "ssh://git@host:2222/srv/git/r.git",
		});
	});
	test.each([
		"ext::sh -c x",
		"file:///etc",
		"--upload-pack=x",
		"https://u:p@h/r",
		"https://u@h/r",
		"https://h/r?x=1",
		"https://h/r#frag",
		"git://h/r",
		"/srv/repo",
		"./repo",
		"fd::3",
		"-oProxyCommand=x",
		"https://h/r s",
		"https://h/a\nb",
		"https://h/../etc",
		"https://h/a//b",
		"https://h:0/r",
		"https://h:99999/r",
		"https://-h/r",
		"https://h",
		"ssh://root@h/r",
		"root@h:r",
		"git@h:/abs",
		"git@h:a?b",
		"ssh://git@h/r\u2028x",
		`https://h/${"a".repeat(500)}`,
		"https://h/$(id)",
		"https://h/`id`",
		"https://h/r;ls",
	])("rejects %j", (value) => {
		expect(tryParseGitUrl(value).ok).toBe(false);
		expect(GitUrl.safeParse(value).success).toBe(false);
	});
	test("GitUrl outputs the normalised form", () => {
		expect(GitUrl.parse("git@github.com:me/r.git")).toBe(
			"ssh://git@github.com/me/r.git",
		);
	});
});

describe("GitRef", () => {
	test.each([
		"a..b",
		"-x",
		"x.lock",
		"/x",
		"x/",
		"a//b",
		"a b",
		"a:b",
		"a~1",
		"x.",
	])("rejects %j", (value) => {
		expect(GitRef.safeParse(value).success).toBe(false);
	});
	test.each(["main", "release/1.2", "v1.0.0", "feature/a-b_c"])(
		"accepts %j",
		(value) => {
			expect(GitRef.safeParse(value).success).toBe(true);
		},
	);
});

describe("ComposePath", () => {
	test.each([
		"../c.yaml",
		"/abs.yaml",
		"a/./b.yaml",
		"a/../b.yaml",
		"c.txt",
		"a b.yaml",
		"a//b.yaml",
		`${"x".repeat(200)}.yaml`,
	])("rejects %j", (value) => {
		expect(ComposePath.safeParse(value).success).toBe(false);
	});
	test.each(["compose.yaml", "deploy/prod/compose.yml", "a-b/c_d.yaml"])(
		"accepts %j",
		(value) => {
			expect(ComposePath.safeParse(value).success).toBe(true);
		},
	);
});

describe("StackSource", () => {
	test("a directory source needs a normalised absolute path", () => {
		expect(
			StackSource.safeParse({
				kind: "directory",
				path: "/srv/stacks/x/../y",
				composeFile: "compose.yaml",
			}).success,
		).toBe(false);
		expect(
			StackSource.safeParse({
				kind: "directory",
				path: "/srv/stacks/x",
				composeFile: "compose.yaml",
			}).success,
		).toBe(true);
	});
	test("a git source normalises its URL", () => {
		const parsed = StackSource.parse({
			kind: "git",
			url: "git@github.com:me/r.git",
			branch: "main",
			composePath: "compose.yaml",
			auth: "deployKey",
			allowLan: false,
		});
		expect(parsed).toMatchObject({ url: "ssh://git@github.com/me/r.git" });
	});
});

describe("CreateStackInput", () => {
	const base = {
		opId: OP,
		name: "jellyfin",
		source: { kind: "inline" },
		compose: "services: {}",
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
	};
	// M-7: the first path segments of the Docker section cannot name a new stack; one that has such a name keeps working
	test.each(DOCKER_ROUTE_NAMES)("a new stack cannot be named %j", (name) => {
		expect(CreateStackInput.safeParse({ ...base, name }).success).toBe(false);
		expect(StackName.safeParse(name).success).toBe(true);
	});
	test("the Docker route names are the section's own pages", () => {
		expect([...DOCKER_ROUTE_NAMES].sort()).toEqual([
			"containers",
			"images",
			"networks",
			"new",
			"volumes",
		]);
	});
	test("an inline stack needs its compose text", () => {
		expect(CreateStackInput.safeParse(base).success).toBe(true);
		expect(
			CreateStackInput.safeParse({ ...base, compose: undefined }).success,
		).toBe(false);
	});
	test("a directory stack must not bring a compose text", () => {
		const dir = {
			...base,
			source: {
				kind: "directory",
				path: "/srv/stacks/x",
				composeFile: "compose.yaml",
			},
		};
		expect(CreateStackInput.safeParse(dir).success).toBe(false);
		expect(
			CreateStackInput.safeParse({ ...dir, compose: undefined }).success,
		).toBe(true);
	});
	test("a compose text over 256 KiB or with NUL is refused", () => {
		expect(
			CreateStackInput.safeParse({ ...base, compose: "x".repeat(262145) })
				.success,
		).toBe(false);
		expect(
			CreateStackInput.safeParse({ ...base, compose: "a\0b" }).success,
		).toBe(false);
	});
	test("at most eight tags", () => {
		const tags = Array.from({ length: 9 }, (_, i) => `t${i}`);
		expect(CreateStackInput.safeParse({ ...base, tags }).success).toBe(false);
	});
});

describe("StackSettingsPatch", () => {
	test("needs at least one key", () => {
		expect(StackSettingsPatch.safeParse({}).success).toBe(false);
		expect(StackSettingsPatch.safeParse({ lanAccess: true }).success).toBe(
			true,
		);
	});
});

describe("StackFilePath", () => {
	test.each(["../a", "/a", "a//b", "a/./b", "a\0b", "a/..", ""])(
		"refuses %j",
		(value) => {
			expect(StackFilePath.safeParse(value).success).toBe(false);
		},
	);
	test("accepts src/app.txt", () => {
		expect(StackFilePath.safeParse("src/app.txt").success).toBe(true);
	});
});

describe("STACK_FILES", () => {
	test("has the documented values", () => {
		expect(STACK_FILES.SNAPSHOT_MAX_BYTES).toBe(50 * 1024 * 1024);
		expect(STACK_FILES.CHANGED_MAX).toBe(500);
		expect(STACK_FILES.DIFF_MAX_BYTES).toBe(FILES.MAX_EDIT_BYTES);
		expect(STACK_FILES.PRE_ROLLBACK_KEEP_MS).toBe(7 * 24 * 3600 * 1000);
		expect(STACK_FILES.GC_EVERY_MS).toBe(24 * 3600 * 1000);
	});
});

describe("Revision files fields", () => {
	const base = {
		rev: 3,
		at: 1_700_000_000_000,
		trigger: "manual",
		message: "",
		commit: null,
		composeSha256: "a".repeat(64),
		result: "succeeded",
		durationMs: 10,
		note: null,
		jobId: null,
		images: [],
	};
	test("parses with the files fields empty", () => {
		const parsed = Revision.parse({
			...base,
			filesVersioned: false,
			filesChanged: null,
			filesNote: null,
		});
		expect(parsed.filesChanged).toBeNull();
	});
	test("parses with a change list and a note", () => {
		const parsed = Revision.parse({
			...base,
			filesVersioned: true,
			filesChanged: {
				entries: [{ path: "app.txt", change: "A", bytes: 4 }],
				total: 1,
			},
			filesNote: "Not versioned (symlink): x",
		});
		expect(parsed.filesChanged?.entries[0]?.change).toBe("A");
	});
});

describe("files diff, status and restore plan", () => {
	test("FilesDiffInput refuses a path with ..", () => {
		expect(
			FilesDiffInput.safeParse({ name: "web", rev: 1, path: "../x" }).success,
		).toBe(false);
		expect(
			FilesDiffInput.safeParse({ name: "web", rev: 1, path: "src/x" }).success,
		).toBe(true);
	});
	test("FilesStatus parses the four states", () => {
		for (const state of ["none", "clean", "changed", "unavailable"]) {
			expect(
				FilesStatus.safeParse({
					state,
					deployedRev: null,
					changed: 0,
					paths: [],
					note: null,
				}).success,
			).toBe(true);
		}
	});
	test("FilesRestorePlan parses a plan", () => {
		expect(
			FilesRestorePlan.safeParse({
				versioned: true,
				note: null,
				replace: ["a"],
				create: [],
				delete: ["b"],
				total: 2,
			}).success,
		).toBe(true);
	});
});
