import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { rawRefIssues } from "./compose-refs.js";
import { composeReads } from "./stack-file.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

// neod judges every file Compose would open for a stack before Compose opens it: what `include` and `extends` name,
// `env_file` and `label_file`, also when a path holds a variable. What it cannot tell it refuses.

const SECRET = "hunter2-of-another-stack";

let h: StackHarness;
/** Every time Compose read the stack's own compose file with the values filled in. */
let filled = 0;

beforeEach(() => {
	h = stackHarness();
	filled = 0;
	const compose = h.host.docker.compose;
	const config = compose.config.bind(compose);
	compose.config = (project, o) => {
		if (o.interpolate && project.files.some((f) => f.endsWith(".yaml")))
			filled += 1;
		return config(project, o);
	};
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

const dirOf = (row: StackRow) => h.service.layoutOf(row).projectDir;

/** A typed-in stack of `compose` with `files` in its folder and another stack's folder beside it. */
async function make(
	compose: string,
	files: Record<string, string> = {},
	name = "mine",
): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose }));
	const row = h.service.store.byName(name) as StackRow;
	const dir = dirOf(row);
	write(join(dir, "../other/.env"), `SECRET=${SECRET}\n`);
	write(
		join(dir, "../other/compose.yaml"),
		`services:\n  db:\n    image: busybox:1.36\n    environment:\n      PASSWORD: ${SECRET}\n`,
	);
	for (const [file, text] of Object.entries(files))
		write(join(dir, file), text);
	return row;
}

async function deploy(row: StackRow) {
	const { jobId, rev } = await h.service.deploy({
		name: row.name,
		opId: opId(),
		acknowledge: [],
	});
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(row.name),
		"the stack to be idle",
	);
	const revision = h.service.store.revision(row.id, rev);
	return { result: revision?.result, note: revision?.note ?? "" };
}

async function refused(row: StackRow, sentence: string | RegExp) {
	filled = 0;
	const done = await deploy(row);
	expect(done.result).toBe("failed");
	if (typeof sentence === "string") expect(done.note).toContain(sentence);
	else expect(done.note).toMatch(sentence);
	expect(done.note).not.toContain(SECRET);
	expect(filled).toBe(0);
}

const OUTSIDE = "must be inside the project folder";
const web = "services:\n  web:\n    image: busybox:1.36\n";
const EXT = "extends: {file: ../other/compose.yaml, service: db}";

describe("every file Compose would open is judged, as Compose reads the compose file", () => {
	test.each([
		[
			"extends behind a merge key",
			`x-a: &a\n  ${EXT}\nservices:\n  web:\n    <<: *a\n    image: busybox:1.36\n`,
			"the extends file ../other/compose.yaml",
		],
		[
			"env_file behind a merge key",
			`x-a: &a\n  env_file: ../other/.env\n${web}    <<: *a\n`,
			"the env_file ../other/.env",
		],
		[
			"an include in a second document",
			`${web}---\ninclude:\n  - ../other/compose.yaml\n`,
			"the include ../other/compose.yaml",
		],
		[
			"an extends in a second document",
			`${web}---\nservices:\n  web:\n    ${EXT}\n`,
			"the extends file ../other/compose.yaml",
		],
	])("%s", async (_what, compose, sentence) => {
		await refused(await make(compose), `${sentence} ${OUTSIDE}`);
	});

	test.each([
		["an alias to nothing", `${web}x-a: *nope\n`],
		["broken YAML", `${web}x-a: [\n`],
		["a line break only Compose takes", `${web}# \u2028include: [x]\n`],
		["a UTF-16 byte order mark", `\uFFFD\uFFFD${web}`],
		["a tag on a key", `${web}    !!binary ZW52X2ZpbGU=: ../other/.env\n`],
		[
			"a tag that drops what neod would judge",
			`include:\n  - path: more.yaml\n    project_directory: !reset sub\n${web}`,
		],
	])(
		"a file neod cannot read as Compose would is refused: %s",
		async (_what, compose) => {
			await refused(
				await make(compose, { "more.yaml": "services: {}\n" }),
				"neod does not read compose.yaml: it ",
			);
		},
	);

	test("a lone carriage return ends a line, as it does for Compose", async () => {
		await refused(
			await make(`# x\rinclude: [../other/compose.yaml]\n${web}`),
			`the include ../other/compose.yaml ${OUTSIDE}`,
		);
	});

	const chain = (n: number) =>
		Object.fromEntries(
			Array.from({ length: n }, (_, i) => [
				`${i}.yaml`,
				i === n - 1
					? "include: [../other/compose.yaml]\n"
					: `include: [${i + 1}.yaml]\n`,
			]),
		);

	test.each([
		[8, `the include ../other/compose.yaml ${OUTSIDE}`],
		[20, "include and extends go further than neod follows"],
	])(
		"a chain of %i files is followed to its end or refused",
		async (n, why) => {
			await refused(await make(`include: [0.yaml]\n${web}`, chain(n)), why);
		},
	);

	test.each([
		[
			"project_directory",
			"include:\n  - path: sub/a.yaml\n    project_directory: .\n",
		],
		[
			"the folder of the first path",
			"include:\n  - path: [a.yaml, sub/a.yaml]\n",
		],
	])(
		"a path in an included file is taken from %s, as Compose takes it",
		async (_what, include) => {
			// (from the file's own folder `sub/` the same text stays inside)
			const extending =
				"services:\n  more:\n    extends: {file: ../other/compose.yaml, service: db}\n";
			await refused(
				await make(`${include}${web}`, {
					"a.yaml": "services: {}\n",
					"sub/a.yaml": extending,
				}),
				`the extends file ../other/compose.yaml ${OUTSIDE}`,
			);
		},
	);

	test("an include with an empty env_file list reads the .env beside it, which is judged", async () => {
		const row = await make(
			`include:\n  - path: sub/a.yaml\n    env_file: []\n${web}`,
			{ "sub/a.yaml": "services: {}\n" },
		);
		const dir = h.service.layoutOf(row).projectDir;
		link(join(dir, "sub/.env"), join(dir, "../other/.env"));
		await refused(row, "neod does not read sub/.env: it is a link");
	});

	test.each([
		"https://example.com/x.git",
		"oci://example.com/x:1",
		"git@example.com:x.git",
		"user@example.com:x.yaml",
		"github.com/example/x.git",
	])(
		"%s is not fetched, also when a file of that name is there",
		async (url) => {
			const files = { [url.replaceAll("//", "/")]: "services: {}\n" };
			await refused(
				await make(`include:\n  - "${url}"\n${web}`, files),
				"an include is not written in a form neod takes (line 2)",
			);
			await refused(
				await make(
					`${web}    extends: {file: "${url}", service: db}\n`,
					files,
					"second",
				),
				"an extends is not written in a form neod takes (line 4)",
			);
		},
	);

	test.each([
		["include", `include: [nope.yaml]\n${web}`, "the include nope.yaml"],
		[
			"extends file",
			`${web}    extends: {file: nope.yaml, service: db}\n`,
			"the extends file nope.yaml",
		],
		["env_file", `${web}    env_file: nope.env\n`, "the env_file nope.env"],
		["label_file", `${web}    label_file: nope\n`, "the label_file nope"],
	])("an %s that is not there is refused", async (_what, compose, sentence) => {
		await refused(await make(compose), `${sentence} is not there`);
	});

	test.each([
		["env_file", `${web}    env_file: ../other/.env\n`, "../other/.env"],
		["env_file", `${web}    env_file: ~/x.env\n`, "~/x.env starts with ~"],
		["label_file", `${web}    label_file: /etc/hostname\n`, "/etc/hostname"],
	])(
		"a %s written outside the folder is refused before Compose reads it",
		async (key, compose, path) => {
			await refused(await make(compose), `the ${key} ${path}`);
		},
	);

	test("an absolute path with .. is refused: behind a link it is not where it looks", async () => {
		// (the folder of the stack to be)
		const first = await make(web, {}, "first");
		const dir = join(dirname(dirOf(first)), "mine");
		const row = await make(`${web}    env_file: ${dir}/l/../.env\n`);
		write(join(dir, "../other/data/x"), "");
		link(join(dir, "l"), join(dir, "../other/data"));
		await refused(row, 'holds "..": write the path without it');
	});

	test("an env_file of an include inside an included file must be written in full", async () => {
		await refused(
			await make(`include: [sub/a.yaml]\n${web}`, {
				"sub/a.yaml": "include:\n  - {path: b.yaml, env_file: x.env}\n",
				"sub/b.yaml": "services: {}\n",
				"sub/x.env": "A=1\n",
			}),
			"move that include to the compose file",
		);
	});

	test("compose files that are too large to read while everything waits are refused at once", async () => {
		await refused(
			await make(`${web}# ${"x".repeat(512 * 1024)}\n`),
			"neod does not read compose.yaml: it is larger than 512 kB",
		);
		const big = `services: {}\n# ${"x".repeat(500 * 1024)}\n`;
		await refused(
			await make(
				`include: [a.yaml, b.yaml, c.yaml]\n${web}`,
				{ "a.yaml": big, "b.yaml": big, "c.yaml": big },
				"second",
			),
			"together they are larger than 1 MB",
		);
	});
});

describe("what ordinary compose files do stays accepted", () => {
	/** (the mock's Compose reads one document and merges neither `include` nor `extends`: neod's own reading only) */
	async function reads(
		compose: string,
		files: Record<string, string>,
	): Promise<string[]> {
		const row = await make(compose, files);
		const dir = dirOf(row);
		write(join(dir, "compose.yaml"), compose);
		return composeReads({
			composeFile: join(dir, "compose.yaml"),
			composeDir: dir,
			projectDir: dir,
		}).issues.map((i) => i.message);
	}

	test("several documents, includes with a folder of their own, a chain, anchors used often and tags that drop ports", async () => {
		const many = Array.from(
			{ length: 150 },
			(_, i) => `  s${i}:\n    <<: *common\n    image: busybox:1.36\n`,
		).join("");
		expect(
			await reads(
				`x-common: &common\n  restart: "no"\n  env_file: app.env\ninclude:\n  - path: sub/a.yaml\n    project_directory: sub\n  - 0.yaml\nservices:\n${many}---\nservices:\n  s0:\n    ports: !reset []\n    volumes: !override\n      - ./data:/data\n    extends: {file: sub/base.yaml, service: base}\n`,
				{
					"app.env": "A=1\n",
					"sub/a.yaml":
						"services:\n  more:\n    image: busybox:1.36\n    env_file: inner.env\n    extends: {file: base.yaml, service: base}\n",
					"sub/inner.env": "B=1\n",
					// (only the service that is taken is judged: the other one names nothing that is there)
					"sub/base.yaml":
						"services:\n  base:\n    env_file: base.env\n  unused:\n    env_file: nope.env\n",
					"sub/base.env": "C=1\n",
					...Object.fromEntries(
						Array.from({ length: 8 }, (_, i) => [
							`${i}.yaml`,
							i === 7 ? "services: {}\n" : `include: [${i + 1}.yaml]\n`,
						]),
					),
				},
			),
		).toEqual([]);
	});
});

// (newer Compose reads files for the hooks of a service and for `jobs` too)
describe("the other places a newer Compose takes a file from", () => {
	const job = "jobs:\n  once:\n    image: busybox:1.36\n";

	test.each([
		[
			"the env_file of a pre_start hook",
			`${web}    pre_start:\n      - command: x\n        env_file: ../other/.env\n`,
			"the env_file ../other/.env",
		],
		[
			"the label_file of a pre_start hook",
			`${web}    pre_start:\n      - command: x\n        label_file: ../other/.env\n`,
			"the label_file ../other/.env",
		],
		[
			"the env_file of a job",
			`${web}${job}    env_file: ../other/.env\n`,
			"the env_file ../other/.env",
		],
		[
			"the extends file of a job",
			`${web}${job}    ${EXT}\n`,
			"the extends file ../other/compose.yaml",
		],
	])("%s", async (_what, compose, sentence) => {
		await refused(await make(compose), `${sentence} ${OUTSIDE}`);
	});

	test("an entry of Compose's own model anywhere in it is held against what was judged", () => {
		const issues = rawRefIssues(
			{
				services: {
					web: { image: "x", environment: { env_file: "/etc/not-a-path" } },
				},
				later: { thing: { env_file: [{ path: "/srv/stacks/other/.env" }] } },
				"x-mine": { env_file: "/etc/not-a-path" },
			} as never,
			[],
			{
				base: "/srv/stacks/mine",
				projectDir: "/srv/stacks/mine",
				refusal: () => null,
			},
		);
		expect(issues.map((i) => i.message)).toEqual([
			"neod does not take the env_file of thing: /srv/stacks/other/.env must be inside the project folder",
		]);
	});
});

describe("a path with a variable is filled in by Compose and judged before it is opened", () => {
	const AWAY = "does not stay inside the project folder once filled in";

	test.each([
		["a default in the path", '"${NOPE:-../other/.env}"', ""],
		["a variable of the project's .env", '"${WHERE}"', "WHERE=../other/.env\n"],
		["an absolute value", '"${WHERE}"', "WHERE=/etc/hostname\n"],
		["a long entry", '[{path: "${NOPE:-../other/.env}", required: false}]', ""],
	])("%s", async (_what, value, dotenv) => {
		const row = await make(`${web}    env_file: ${value}\n`, {
			".env": dotenv,
		});
		await refused(row, AWAY);
	});

	test("a label_file", async () => {
		await refused(
			await make(`${web}    label_file: "\${L:-../other/.env}"\n`),
			`neod does not take the label_file of service web: \${L:-../other/.env} ${AWAY}`,
		);
	});

	test("an included file's variable, where the include brings an env file, is refused", async () => {
		const row = await make(`include: [sub/a.yaml]\n${web}`, {
			"sub/a.yaml":
				'services:\n  more:\n    image: busybox:1.36\n    env_file: "${WHERE}"\n',
			"sub/.env": "WHERE=../../other/.env\n",
		});
		await refused(
			row,
			"holds a variable in a file that is included with an env file",
		);
	});

	test("what the variable stands for is in no sentence, it may be a secret", async () => {
		const row = await make(`${web}    env_file: "\${TOKEN}"\n`, {
			".env": `TOKEN=../other/${SECRET}\n`,
		});
		await refused(row, AWAY);
	});

	test("an ordinary default stays accepted, and so does one from the .env", async () => {
		const row = await make(
			`${web}    env_file: ["\${ENV_FILE:-app.env}", "\${MORE}"]\n    label_file: "\${L:-labels}"\n`,
			{
				".env": "MORE=sub/more.env\n",
				"app.env": "A=1\n",
				"sub/more.env": "B=2\n",
				labels: "a=b\n",
			},
		);
		expect((await deploy(row)).result).toBe("succeeded");
	});

	test("an optional one that stands for nothing stays accepted", async () => {
		const row = await make(
			`${web}    env_file: [{path: "\${NOPE}", required: false}, {path: local.env, required: false}]\n`,
		);
		expect((await deploy(row)).result).toBe("succeeded");
	});

	test("the check in the editor says it too, and fills nothing of the file in", async () => {
		const row = await make(web);
		filled = 0;
		const check = await h.service.validate({
			name: row.name,
			text: `${web}    env_file: "\${NOPE:-../other/.env}"\n`,
		});
		expect(check.ok).toBe(false);
		expect(check.issues.map((i) => i.message).join("\n")).toContain(AWAY);
		expect(filled).toBe(0);
	});

	test("nothing of neod's is left behind", async () => {
		const row = await make(`${web}    env_file: "\${ENV_FILE:-app.env}"\n`, {
			"app.env": "A=1\n",
		});
		await deploy(row);
		const { readdirSync } = await import("node:fs");
		const state = dirname(h.service.layoutOf(row).frozen);
		expect(readdirSync(state).filter((n) => n.startsWith("paths-"))).toEqual(
			[],
		);
	});
});
