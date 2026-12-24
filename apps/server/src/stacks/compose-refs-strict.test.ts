import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { rawRefIssues, variableRefIssues } from "./compose-refs.js";
import { composeReads, stackReader } from "./stack-file.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

// Where neod's reading of a compose file could differ from Compose's own, neod refuses the file instead of guessing.
// Every case here is read by the walk alone, as the deploy and the editor's check run it first.

const SECRET = "hunter2-of-another-stack";

let h: StackHarness;

beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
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

/** A stack folder that holds `compose` and `files`, with another stack's folder beside it. */
async function folder(
	compose: string,
	files: Record<string, string> = {},
	name = "mine",
) {
	await h.service.create(inlineInput(name));
	const row = h.service.store.byName(name) as StackRow;
	const dir = h.service.layoutOf(row).projectDir;
	write(join(dir, "../other/.env"), `SECRET=${SECRET}\n`);
	write(
		join(dir, "../other/compose.yaml"),
		`services:\n  db:\n    image: busybox:1.36\n    environment:\n      PASSWORD: ${SECRET}\n`,
	);
	for (const [file, text] of Object.entries(files))
		write(join(dir, file), text);
	write(join(dir, "compose.yaml"), compose);
	return {
		row,
		dir,
		reads: {
			composeFile: join(dir, "compose.yaml"),
			composeDir: dir,
			projectDir: dir,
		},
	};
}

const said = (reads: Parameters<typeof composeReads>[0]) =>
	composeReads(reads)
		.issues.map((i) => i.message)
		.join("\n");

async function judged(compose: string, files: Record<string, string> = {}) {
	return said((await folder(compose, files)).reads);
}

const web = "services:\n  web:\n    image: busybox:1.36\n";
const EXT = "extends: {file: ../other/compose.yaml, service: db}";
const A = { "a.yaml": "services: {}\n" };
const UNCHANGED = "does not reach Compose unchanged";
const INCLUDE = "an include is not written in a form neod takes";
const EXTENDS = "an extends is not written in a form neod takes";

describe("a variable in a file that is included with an env file is not guessed", () => {
	const inner = (value: string) =>
		`services:\n  more:\n    image: busybox:1.36\n    ${value}\n`;

	test.each<[string, Record<string, string>, string]>([
		[
			"an env_file of a service",
			{
				".env": "X=../../other/.env\n",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: what the file holds
				"sub/.env": "P=${X:-safe.env}\n",
				"sub/a.yaml": inner('env_file: "${P}"'),
				"sub/safe.env": "A=1\n",
			},
			"env_file",
		],
		[
			"a label_file",
			{ "sub/.env": "P=labels\n", "sub/a.yaml": inner('label_file: "${P}"') },
			"label_file",
		],
		[
			"a file included by an included one",
			{
				"sub/.env": "P=x.env\n",
				"sub/a.yaml": "include: [b.yaml]\n",
				"sub/b.yaml": inner('env_file: "${P}"'),
			},
			"env_file",
		],
		[
			"a file extended from an included one",
			{
				"sub/.env": "P=x.env\n",
				"sub/a.yaml": inner("extends: {file: base.yaml, service: base}"),
				"sub/base.yaml": 'services:\n  base:\n    env_file: "${P}"\n',
			},
			"env_file",
		],
	])("%s", async (_what, files, key) => {
		const message = await judged(`include: [sub/a.yaml]\n${web}`, files);
		expect(message).toContain(`the ${key} of service`);
		expect(message).toContain(
			"holds a variable in a file that is included with an env file",
		);
	});

	test("without an env file of its own the variable is filled in as in the compose file", async () => {
		const { reads } = await folder(`include: [sub/a.yaml]\n${web}`, {
			"sub/a.yaml": inner('env_file: "${P:-x.env}"'),
			"sub/x.env": "A=1\n",
		});
		const refs = composeReads(reads);
		expect(refs.issues).toEqual([]);
		expect(refs.variables).toHaveLength(1);
	});
});

describe("a path that does not reach Compose unchanged is refused", () => {
	test.each([
		["\\N", "\u0085"],
		["\\L", "\u2028"],
		["\\P", "\u2029"],
		["\\t", "\t"],
		["\\0", "\0"],
		["\\uFFFD", "\uFFFD"],
	])("written as the escape %s", async (written, character) => {
		const compose = `${web}    env_file: "x${written}y\${E:-}"\n`;
		const files: Record<string, string> = { "x y": "A=1\n" };
		const { dir, reads } = await folder(compose, files);
		if (character !== "\0") link(join(dir, `x${character}y`), "../other/.env");
		expect(said(reads)).toContain("does not reach Compose unchanged");
		expect(composeReads(reads).variables).toEqual([]);
	});

	test.each([
		["env_file", `${web}    env_file: "x\\Ny"\n`, UNCHANGED],
		["label_file", `${web}    label_file: "x\\Ly"\n`, UNCHANGED],
		["include", `include: ["x\\Py"]\n${web}`, INCLUDE],
		[
			"extends file",
			`${web}    extends: {file: "x\\Ny", service: db}\n`,
			EXTENDS,
		],
		[
			"include env_file",
			`include: [{path: a.yaml, env_file: "x\\Ny"}]\n`,
			INCLUDE,
		],
	])("as a literal %s", async (_what, compose, sentence) => {
		expect(await judged(compose, A)).toContain(sentence);
	});

	test.each([
		["U+0085", "\u0085"],
		["U+2028", "\u2028"],
		["bytes that are not UTF-8", "\uFFFD"],
	])(
		"also once it is filled in, with %s, and what Compose is given is all escaped",
		async (_what, character) => {
			const { dir, reads } = await folder(`${web}    env_file: "\${V}é😀"\n`);
			const written: string[] = [];
			const { readFileSync } = await import("node:fs");
			const issues = await variableRefIssues({
				variables: composeReads(reads).variables,
				compose: {
					config: async (project) => {
						written.push(readFileSync(project.files[0] as string, "utf8"));
						return {
							model: { "x-neod-paths": [`x${character}y`] },
						} as never;
					},
				},
				project: {
					name: "mine",
					directory: dir,
					files: [],
					envFiles: [],
				},
				work: join(dir, "work"),
				projectDir: dir,
				...stackReader(reads),
			});
			expect(issues.map((i) => i.message).join("\n")).toContain(
				"does not reach Compose unchanged",
			);
			expect(written[0]).toMatch(/^[\x20-\x7e]*$/);
			expect(written[0]).toContain("\\u00e9\\U0001f600");
		},
	);

	test.each([
		["a part that starts with ~", `${web}    env_file: ./~/x.env\n`, "~"],
		["one behind ..", `${web}    env_file: sub/../~x\n`, "~"],
		[
			"a colon in an include",
			`include: ["./git@example.com:x.yaml"]\n${web}`,
			INCLUDE,
		],
		[
			"github.com in a relative path",
			`${web}    extends: {file: ./github.com/x/y.yaml, service: db}\n`,
			EXTENDS,
		],
		["a name ending in .git", `include: [example.com/x.git]\n${web}`, INCLUDE],
		[
			"a path written over two lines",
			`${web}    env_file: a\n      b\n`,
			"written over more than one line",
		],
		["a path as a block", `include:\n  - >-\n    a.yaml\n${web}`, INCLUDE],
	])("%s", async (_what, compose, sentence) => {
		expect(
			await judged(compose, {
				...A,
				"~/x.env": "A=1\n",
				"a b": "A=1\n",
				"git@example.com:x.yaml": "services: {}\n",
				"github.com/x/y.yaml": "services:\n  db:\n    image: x\n",
				"example.com/x.git": "services: {}\n",
			}),
		).toContain(sentence);
	});
});

describe("YAML that the two parsers may take differently is refused", () => {
	const one = `    ${EXT}\n  yes:\n    image: busybox:1.36\n`;

	test.each<[string, string, string]>([
		[
			"a version directive",
			`%YAML 1.1\n---\nservices:\n  on:\n${one}`,
			"starts with a %YAML or %TAG line",
		],
		[
			"a version directive on a later document",
			`${web}...\n%YAML 1.2\n---\nservices: {}\n`,
			"starts with a %YAML or %TAG line",
		],
		[
			"a tag directive",
			`%TAG !! tag:example.com,2000:\n---\n${web}`,
			"starts with a %YAML or %TAG line",
		],
		[
			"a key named twice, one with a tag",
			`services:\n  configs:\n    ${EXT}\n  configs: !reset {}\n`,
			"names a key twice",
		],
		["a key named twice", `${web}    image: busybox\n`, "names a key twice"],
		[
			"a list as a key",
			`${web}x-a:\n  ? [a, b]\n  : c\n`,
			"a key is a list, a map or an alias",
		],
		[
			"an alias as a key",
			`x-a: &a image\n${web}x-b:\n  *a : c\n`,
			"a key is a list, a map or an alias",
		],
		[
			"a merge key with a tag",
			`x-a: &a {project_directory: sub}\n${web}x-b:\n  !!str <<: *a\n`,
			"a merge key with a tag",
		],
		[
			"an anchor name with other characters",
			`x-a: &a.b c\n${web}`,
			"an anchor or alias name",
		],
		[
			"an anchor name that ends in a colon",
			`x-a: &a: v\n${web}`,
			"an anchor or alias name",
		],
		[
			"a ? at the start of a word in braces",
			`${web}x-a: {service: web, ?file: a}\n`,
			"starts a word with ? or :",
		],
		[
			"a : at the start of a word in brackets",
			`${web}    ports: [:80]\n`,
			"starts a word with ? or :",
		],
		[
			"a reset deeper than the keys of a service",
			`${web}    deploy:\n      labels: !reset []\n`,
			"tag",
		],
		[
			"a reset outside the services",
			`x-a: &a\n  ports: !reset []\n${web}`,
			"tag",
		],
	])("%s", async (_what, compose, sentence) => {
		const message = await judged(compose);
		expect(message).toContain("neod does not read compose.yaml: ");
		expect(message).toContain(sentence);
		expect(message).not.toContain(SECRET);
	});

	test("an extended file of more than one document", async () => {
		const files = {
			"base.yaml":
				"services:\n  svc:\n    extends: {file: more.yaml, service: ok}\n---\nservices:\n  svc:\n    extends: {service: hidden}\n",
			"more.yaml": `services:\n  ok:\n    image: busybox\n  hidden:\n    ${EXT}\n`,
		};
		expect(
			await judged(
				`${web}    extends: {file: base.yaml, service: svc}\n`,
				files,
			),
		).toContain(
			"neod does not read base.yaml: a file that others extend has to be one document",
		);
	});

	test("the same file included and extended is refused only as an extended one", async () => {
		const two = "services: {}\n---\nservices: {}\n";
		expect(
			await judged(`include: [two.yaml]\n${web}`, { "two.yaml": two }),
		).toBe("");
	});
});

describe("include and extends are taken in a few plain forms, and in no other", () => {
	const FILES = {
		...A,
		"b.yaml": "services: {}\n",
		"01-db/compose.yaml": "services: {}\n",
		"packages/@example/api/compose.yaml": "services: {}\n",
		"my app/compose.yml": "services: {}\n",
		"sub/a.yaml": "services: {}\n",
		"sub/base.yaml": "services: {base: {image: x}, 10: {image: x}}\n",
		"1_0/x.env": "A=1\n",
		"2024-01/a.yaml": "services: {}\n",
		"x.env": "A=1\n",
		"y.env": "A=1\n",
	};

	test.each([
		["nothing", ""],
		["an empty list", " []"],
		["paths", "\n  - a.yaml\n  - ./sub/a.yaml\n  - sub/../b.yaml"],
		["in quotes", `\n  - "a.yaml"\n  - './b.yaml'`],
		[
			"folders that begin with a digit or an @, or hold a space",
			"\n  - 01-db/compose.yaml\n  - packages/@example/api/compose.yaml\n  - my app/compose.yml",
		],
		[
			"an entry with each key",
			"\n  - path: sub/a.yaml\n    project_directory: .\n    env_file: x.env",
		],
		[
			"an entry with lists",
			"\n  - path: [a.yaml, sub/a.yaml]\n    env_file:\n      - x.env\n      - ./y.env",
		],
		[
			"a folder that looks like a number, with ./ or in quotes",
			`\n  - path: a.yaml\n    project_directory: ./1_0\n  - path: b.yaml\n    project_directory: "1_0"`,
		],
		["a comment beside", " # more\n  - a.yaml # one"],
	])("include, taken: %s", async (_what, value) => {
		expect(await judged(`include:${value}\n${web}`, FILES)).toBe("");
	});

	test.each([
		["service", "base2"],
		["a map with a service", "{service: base2}"],
		["a file", "{file: sub/base.yaml, service: base}"],
		["quotes", `{file: "./sub/base.yaml", service: 'base'}`],
	])("extends, taken: %s", async (_what, value) => {
		expect(
			await judged(`${web}    extends: ${value}\n  base2: {image: x}\n`, FILES),
		).toBe("");
	});

	const numbers = [
		"1_0",
		"-1_0",
		"-_1_0",
		"+1",
		".5",
		"0b11",
		"0B11",
		"0X1A",
		"0o7",
		"0x_f",
		"1e3",
		"1:20",
		"2024-01-02",
		"on",
		"No",
		"~",
		"null",
	];

	test.each([
		...numbers.map((n) => `{path: a.yaml, project_directory: ${n}}`),
		...numbers,
		'{path: a.yaml, project_directory: !!int "1_1"}',
		"{path: a.yaml, project_directory: !!str 10}",
		"{path: a.yaml, project_directory: 10}",
		"{path: a.yaml, project_directory: }",
		'{path: a.yaml, project_directory: ""}',
		"{path: a.yaml, project_directory: [sub]}",
		'{path: a.yaml, project_directory: "s\\x75b"}',
		"{path: a.yaml, project_directory: /srv}",
		"{path: a.yaml, Env_File: x.env}",
		"{path: a.yaml, Project_Directory: sub}",
		"{path: a.yaml, ENV_FILE: x.env}",
		"{path: a.yaml, extra: 1}",
		"{path: a.yaml, env_file: [{path: x.env}]}",
		"{path: a.yaml, env_file: 1_0}",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: what the file holds
		'{path: a.yaml, env_file: "${E}"}',
		"{path: []}",
		"{env_file: x.env}",
		"{<<: *entry}",
		"*path",
		"[a.yaml]",
		"~/a.yaml",
		"é.yaml",
		"git@example.com/a.yaml",
		`"${"a".repeat(600)}.yaml"`,
	])("include, refused: %s", async (item) => {
		expect(
			await judged(
				`x-e: &entry {path: a.yaml}\nx-p: &path a.yaml\ninclude:\n  - ${item}\n${web}`,
				FILES,
			),
		).toContain(INCLUDE);
	});

	test.each([
		["a word", "include: a.yaml\n"],
		["a mapping", "include: {path: a.yaml}\n"],
		["an alias", "x-i: &i [a.yaml]\ninclude: *i\n"],
		["a merge key", "x-i: &i {include: [a.yaml]}\n<<: *i\n"],
	])("an include that is no list of its own: %s", async (_what, include) => {
		expect(await judged(`${include}${web}`, FILES)).toContain(INCLUDE);
	});

	test.each([
		...numbers,
		"",
		"[base]",
		"*name",
		"{<<: *entry}",
		"{file: sub/base.yaml}",
		"{file: , service: base}",
		"{file: 1_0, service: base}",
		"{file: sub/base.yaml, service: 10}",
		"{file: sub/base.yaml, service: 0xA}",
		"{file: sub/base.yaml, service: base, extra: 1}",
		"{File: sub/base.yaml, service: base}",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: what the file holds
		'{file: sub/base.yaml, service: "${S}"}',
		"{file: sub/base.yaml, service: >-\n        base\n      }",
		"{file: sub/base.yaml, service: ba\n        se}",
	])("extends, refused: %s", async (value) => {
		const start =
			"x-e: &entry {service: base}\nx-n: &name base\nx-s: &s\n  extends: ";
		const message = await judged(`${start}${value}\n${web}    <<: *s\n`, FILES);
		expect(message).toContain("neod does not read compose.yaml: ");
		// (a block text inside braces is no YAML at all)
		if (!value.includes(">-")) expect(message).toContain(EXTENDS);
	});

	test("a service that is not in the file others extend is refused", async () => {
		expect(
			await judged(
				`${web}    extends: {file: sub/base.yaml, service: nope}\n`,
				FILES,
			),
		).toBe(
			"an extends names the service nope, which is not in sub/base.yaml: write the name of one that is",
		);
	});
});

describe("what neod judges for one stack has an end", () => {
	const MANY =
		"name more services, files and folders than neod judges (1000 in all)";
	/** The time of the walk alone: the files are there before. */
	async function timed(compose: string, files: Record<string, string> = {}) {
		const { reads } = await folder(compose, files);
		const start = performance.now();
		const message = said(reads);
		return { message, took: performance.now() - start };
	}
	test.each<[string, string, string]>([
		[
			"a list of files that 199 services share",
			`x-e: &e [${Array(1000).fill("a.env").join(", ")}]\nservices:\n${Array.from(
				{ length: 199 },
				(_, i) => `  s${i}: {image: x, env_file: *e}\n`,
			).join("")}`,
			MANY,
		],
		[
			"60000 files of one service",
			`services:\n  web:\n    env_file:\n${"    - b\n".repeat(60_000)}`,
			MANY,
		],
		[
			"one path of 200000 folders",
			`${web}    env_file: ${"a/".repeat(200_000)}x\n`,
			"is longer than 512 characters",
		],
		[
			"one such path that 1500 services share",
			`x-e: &e ${"a/".repeat(200_000)}x\nservices:\n${Array.from(
				{ length: 1500 },
				(_, i) => `  s${i}: {env_file: *e}\n`,
			).join("")}`,
			"is longer than 512 characters",
		],
		[
			"20000 includes of one file",
			`include:\n${"  - a.yaml\n".repeat(20_000)}${web}`,
			MANY,
		],
		["60000 documents", `${web}${"---\n{}\n".repeat(60_000)}`, MANY],
	])("%s", async (_what, compose, sentence) => {
		const { message, took } = await timed(compose, { ...A, "a.env": "A=1\n" });
		expect(message).toContain(sentence);
		// (reading a text of this size as YAML is most of it)
		expect(took).toBeLessThan(5000);
	});

	const LONG = `${"./".repeat(300)}sub`;
	test.each<[string, string, string]>([
		["build folder", `build: ${LONG}`, "the build folder"],
		[
			"build folder with a variable",
			`build: ${LONG}/\${SUB}`,
			"the build folder",
		],
		[
			"Dockerfile",
			`build: {context: ., dockerfile: ${LONG}/Dockerfile}`,
			"the Dockerfile",
		],
	])(
		"a %s written longer than 512 characters is refused, not passed over",
		async (_what, key, what) => {
			const message = await judged(`${web}    ${key}\n`);
			expect(message).toContain(what);
			expect(message).toContain("is longer than 512 characters");
		},
	);

	test("a long address to build from is no path", async () => {
		const address = `https://example.com/app.git#${"a".repeat(600)}`;
		expect(await judged(`${web}    build: ${address}\n`)).toBe("");
	});

	test("a refusal names a long service by its beginning only", async () => {
		const name = "s".repeat(100_000);
		const files = Array.from({ length: 20 }, (_, i) => `${i}.env`);
		const { reads } = await folder(
			`services:\n  ? ${name}\n  : {image: x, env_file: [${files.join(", ")}]}\n`,
		);
		const { issues } = composeReads(reads);
		expect(issues).toHaveLength(20);
		for (const issue of issues) expect(issue.service).toBe(name.slice(0, 200));
		expect(JSON.stringify(issues).length).toBeLessThan(20_000);
	});

	test.each<[string, string[]]>([
		["files", Array.from({ length: 990 }, (_, i) => `${i}.env`)],
		[
			"folders on the way",
			Array.from({ length: 3 }, (_, i) => `d${i}/${"a/".repeat(246)}x.env`),
		],
	])(
		"as many %s as are judged take well below a second",
		async (_what, names) => {
			const { message, took } = await timed(
				`services:\n  web:\n    image: x\n    env_file:\n${names
					.map((name) => `      - {path: ${name}, required: false}\n`)
					.join("")}`,
				names.length > 3
					? Object.fromEntries(names.map((name) => [name, "A=1\n"]))
					: {},
			);
			expect(message).toBe("");
			expect(took).toBeLessThan(2500);
		},
	);

	test("more folders on the way than are judged", async () => {
		const paths = Array.from(
			{ length: 1500 },
			(_, i) => `d${i}/${"a/".repeat(100)}x`,
		);
		const { message, took } = await timed(
			`services:\n  web:\n    build: {context: ${paths[0]}}\n    env_file: [${paths.join(", ")}]\n`,
		);
		expect(message).toContain(MANY);
		expect(took).toBeLessThan(5000);
	});

	test("the later checks have the same end", async () => {
		const { dir, reads } = await folder(web);
		const paths = Array.from({ length: 5000 }, (_, i) => `d${i}/a/b.env`);
		const o = {
			...stackReader(reads),
			base: dir,
			projectDir: dir,
		};
		const start = performance.now();
		const raw = rawRefIssues(
			{ services: { web: { env_file: paths } } } as never,
			[],
			o,
		);
		const filled = await variableRefIssues({
			...o,
			variables: paths.map((_, i) => ({
				key: "env_file",
				value: `\${P${i}}`,
				base: dir,
				optional: true,
				service: "web",
			})),
			compose: {
				config: async () => ({ model: { "x-neod-paths": paths } }) as never,
			},
			project: { name: "mine", directory: dir, files: [], envFiles: [] },
			work: join(dir, "work"),
		});
		expect(performance.now() - start).toBeLessThan(1800);
		expect(raw.at(-1)?.message).toContain(MANY);
		expect(filled.at(-1)?.message).toContain(MANY);
	});
});

describe("aliases and merge keys cannot make neod work for long", () => {
	const MAX = 512 * 1024;
	const STANDS = "stand for more than neod reads";

	/** One large mapping and as many merges of it as fit in the largest file neod reads. */
	function merges(): string {
		let keys = "";
		for (let i = 0; keys.length < MAX / 2; i++) keys += `  k${i}: 1\n`;
		let out = `x-a: &a\n${keys}services:\n`;
		for (let i = 0; i < 990; i++) {
			const one = `  s${i}: {<<: *a, image: x}\n`;
			if (out.length + one.length > MAX) break;
			out += one;
		}
		return out;
	}
	/** Nine levels of lists that each hold the one before nine times. */
	const laughs = `x-0: &a0 [x, x, x, x, x, x, x, x, x]\n${Array.from(
		{ length: 9 },
		(_, i) =>
			`x-${i + 1}: &a${i + 1} [${Array(9).fill(`*a${i}`).join(", ")}]\n`,
	).join("")}services:\n  web:\n    env_file: *a9\n`;
	/** Maps written into each other's merge keys. */
	const nested = `services:\n  web:\n    <<: ${"{<<: ".repeat(60)}{${Array.from(
		{ length: 40_000 },
		(_, i) => `k${i}: 1`,
	).join(", ")}}${"}".repeat(60)}\n`;
	/** A long list of environment files that every service shares. */
	const shared = `x-e: &e [${Array(20000).fill("a.env").join(", ")}]\nservices:\n${Array.from(
		{ length: 900 },
		(_, i) => `  s${i}: {env_file: *e}\n`,
	).join("")}`;

	test.each([
		["merges of a large mapping", merges()],
		["lists of lists", laughs],
		["merge keys inside merge keys", nested],
		["a long shared list", shared],
	])("%s", async (_what, compose) => {
		expect(compose.length).toBeLessThanOrEqual(MAX);
		const { reads } = await folder(compose, { "a.env": "A=1\n" });
		const start = performance.now();
		const message = said(reads);
		expect(performance.now() - start).toBeLessThan(5000);
		expect(message).toContain(STANDS);
	});

	test("more aliases than any compose file has", async () => {
		const compose = `x-a: &a 1\nx-b: [${Array(2500).fill("*a").join(", ")}]\n${web}`;
		expect(await judged(compose)).toContain(STANDS);
	});

	test("an alias inside what it names", async () => {
		expect(await judged(`x-a: &a [*a]\n${web}`)).toContain(
			"an alias stands inside what it names",
		);
	});
});

describe("ordinary compose files stay accepted", () => {
	test("40 services that each extend a template of one common file", async () => {
		const template = (i: number) =>
			`  t${i}:\n    image: busybox:1.36\n    env_file: t.env\n    labels:\n      about: "${"x".repeat(800)}"\n`;
		const common = `services:\n${Array.from({ length: 40 }, (_, i) => template(i)).join("")}`;
		expect(common.length).toBeGreaterThan(32 * 1024);
		const compose = `services:\n${Array.from(
			{ length: 40 },
			(_, i) => `  s${i}:\n    extends: {file: common.yaml, service: t${i}}\n`,
		).join("")}`;
		expect(
			await judged(compose, { "common.yaml": common, "t.env": "A=1\n" }),
		).toBe("");
	});

	test("many more services than files neod follows may extend one file", async () => {
		const common = `services:\n${Array.from({ length: 200 }, (_, i) => `  t${i}: {image: x}\n`).join("")}`;
		const compose = `services:\n${Array.from(
			{ length: 200 },
			(_, i) => `  s${i}: {extends: {file: common.yaml, service: t${i}}}\n`,
		).join("")}`;
		expect(await judged(compose, { "common.yaml": common })).toBe("");
	});

	test("anchors shared by 120 services, nested merges, resets and overrides", async () => {
		const compose = `x-log: &logging
  driver: json-file
  options: {max-size: "10m", max-file: "3"}
x-env: &env
  TZ: UTC
  A: "1"
x-base: &base
  restart: unless-stopped
  logging: *logging
x-app: &app
  <<: *base
  environment:
    <<: *env
    B: "2"
  healthcheck:
    test: ["CMD", "curl", "-f", "http://localhost/?a=1"]
services:
${Array.from({ length: 120 }, (_, i) => `  s${i}:\n    <<: *app\n    image: busybox:1.36\n    command: ["sh", "-c", "echo ?"]\n`).join("")}  web:
    <<: [*app, *base]
    image: busybox:1.36
    ports: !reset []
    volumes: !override
      - ./data:/data
    command: |
      echo one
      echo two
`;
		expect(await judged(compose)).toBe("");
	});
});
