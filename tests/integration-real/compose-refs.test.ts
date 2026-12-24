import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	rawRefIssues,
	variableRefIssues,
} from "../../apps/server/src/stacks/compose-refs.js";
import {
	composeReads,
	stackReader,
} from "../../apps/server/src/stacks/stack-file.js";
import type { DockerDriver } from "../../packages/host/src/ports.js";
import {
	cleanupInnerDocker,
	dockerExec,
	ensureDockerHost,
	expectWallOn,
	targetDocker,
} from "./docker-host.js";
import { container, skipRealHost } from "./helpers.js";

// What neod judges before Compose opens a file, held against the real Compose: each way of naming a file that neod refuses
// is one Compose really follows, what Compose answers without the values is what neod expects, and ordinary stacks start.
// The files lie at the same path here (where neod reads them) and in the dev target (where Compose does).

const MINUTES = 60_000;
const MARK = "of-another-stack";
const web =
	"services:\n  web:\n    image: busybox:1.37\n    command: ['sleep', '600']\n";
const serviceOf = (name: string) =>
	`services:\n  ${name}:\n    image: busybox:1.37\n    command: ['sleep', '600']\n`;
/** A second service of another folder's compose file: what a stack must not be able to take in. */
const OTHER = `services:\n  db:\n    image: busybox:1.37\n    command: ['true']\n    environment:\n      MARK: ${MARK}\n`;

describe.skipIf(skipRealHost)("compose references against real Compose", () => {
	let base = "";
	beforeAll(async () => {
		ensureDockerHost();
		cleanupInnerDocker();
		base = realpathSync(mkdtempSync("/var/tmp/neo-refs-"));
		await expectWallOn();
	}, 45 * MINUTES);
	afterAll(() => {
		cleanupInnerDocker();
		execFileSync("docker", ["exec", container, "rm", "-rf", base]);
		rmSync(base, { recursive: true, force: true });
	}, 5 * MINUTES);

	/** The driver as the server has it: limited. */
	const driver = () => targetDocker();
	const unlimited = () => targetDocker({ wall: "off" });

	/** The folder of this machine, as it is, at the same path in the dev target. */
	function carry(folder: string): void {
		execFileSync("docker", ["exec", container, "mkdir", "-p", folder]);
		execFileSync("docker", ["cp", `${folder}/.`, `${container}:${folder}`]);
		execFileSync("docker", [
			"exec",
			container,
			"chown",
			"-R",
			"neo:neo",
			folder,
		]);
	}

	/** A stack `name` of `files`, with another stack's folder beside it. */
	function stack(name: string, files: Record<string, string>) {
		const root = join(base, name);
		const dir = join(root, "mine");
		for (const [file, text] of Object.entries({
			"../other/compose.yaml": OTHER,
			"../other/.env": `MARK=${MARK}\n`,
			".env": "",
			...files,
		})) {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), text);
		}
		const work = join(root, "work");
		mkdirSync(work, { recursive: true });
		carry(root);
		const project = {
			name: `neo-t-refs-${name}`,
			directory: dir,
			files: [join(dir, "compose.yaml")],
			envFiles: [join(dir, ".env")],
		};
		const reads = {
			composeFile: join(dir, "compose.yaml"),
			composeDir: dir,
			projectDir: dir,
		};
		return { dir, work, project, reads };
	}

	/** A link in the stack's folder, here and in the dev target, in place of what is there. */
	function link(s: ReturnType<typeof stack>, name: string, target: string) {
		const path = join(s.dir, name);
		rmSync(path, { force: true });
		symlinkSync(target, path);
		execFileSync("docker", ["exec", container, "ln", "-sfn", target, path]);
	}

	/** neod's gate as the deploy runs it: its own reading, then what Compose answers. */
	async function gate(
		s: ReturnType<typeof stack>,
		compose: DockerDriver["compose"],
	): Promise<string[]> {
		const refs = composeReads(s.reads);
		if (refs.issues.length > 0) return refs.issues.map((i) => i.message);
		const raw = (await compose.config(s.project, { interpolate: false })).model;
		const judged = {
			base: s.dir,
			projectDir: s.dir,
			...stackReader(s.reads),
		};
		const asked: typeof compose.config = (project, o) => {
			// (neod writes its own file beside the stack: the dev target needs it too)
			carry(dirname(project.files[0] ?? ""));
			return compose.config(project, o);
		};
		return [
			...rawRefIssues(raw, refs.variables, judged),
			...(await variableRefIssues({
				...judged,
				variables: refs.variables,
				compose: { config: asked },
				project: s.project,
				work: s.work,
			})),
		].map((i) => i.message);
	}

	/** What Compose makes of the stack when it is not limited. */
	const seen = async (s: ReturnType<typeof stack>) =>
		JSON.stringify(
			(await unlimited().compose.config(s.project, { interpolate: true }))
				.model,
		);

	/** What the files of `ordinary-forms` set, each from another folder. */
	const FROM = ["FROM_FAR", "FROM_THREE", "FROM_FOUR", "FROM_FIVE"];

	const EXT = "extends: {file: ../other/compose.yaml, service: db}";

	/** Each names a file of the other folder in a way Compose follows. */
	const LEADS_OUT: [string, Record<string, string>][] = [
		[
			"default",
			{ "compose.yaml": `${web}    env_file: "\${NOPE:-../other/.env}"\n` },
		],
		[
			"dotenv",
			{
				"compose.yaml": `${web}    env_file: "\${WHERE}"\n`,
				".env": "WHERE=../other/.env\n",
			},
		],
		[
			"merge-key",
			{
				"compose.yaml": `x-a: &a\n  ${EXT}\nservices:\n  web:\n    <<: *a\n    image: busybox:1.37\n`,
			},
		],
		[
			"second-document",
			{ "compose.yaml": `${web}---\ninclude:\n  - ../other/compose.yaml\n` },
		],
		[
			"line-break",
			{
				"compose.yaml": `# \u2028include: [../other/compose.yaml]\n${web}`,
			},
		],
		[
			"long-chain",
			{
				"compose.yaml": `include: [0.yaml]\n${web}`,
				...Object.fromEntries(
					Array.from({ length: 7 }, (_, i) => [
						`${i}.yaml`,
						i === 6
							? "include: [../other/compose.yaml]\n"
							: `include: [${i + 1}.yaml]\n`,
					]),
				),
			},
		],
		[
			"project-directory",
			{
				"compose.yaml": `include:\n  - path: sub/a.yaml\n    project_directory: .\n${web}`,
				"sub/a.yaml":
					"services:\n  more:\n    extends: {file: ../other/compose.yaml, service: db}\n",
			},
		],
		[
			"first-path",
			{
				"compose.yaml": `include:\n  - path: [a.yaml, sub/a.yaml]\n${web}`,
				"a.yaml": "services: {}\n",
				"sub/a.yaml":
					"services:\n  more:\n    extends: {file: ../other/compose.yaml, service: db}\n",
			},
		],
		[
			"empty-env-list",
			{
				"compose.yaml": `include:\n  - path: sub/a.yaml\n    env_file: []\n${web}`,
				"sub/a.yaml":
					"services:\n  more:\n    image: busybox:1.37\n    environment:\n      MARK: ${MARK}\n",
				"sub/.env": `MARK=${MARK}\n`,
			},
		],
		[
			"include-env-file",
			{
				"compose.yaml": `include: [sub/a.yaml]\n${web}`,
				".env": "X=../../other/.env\n",
				"sub/.env": "P=${X:-safe.env}\n",
				"sub/a.yaml":
					'services:\n  more:\n    image: busybox:1.37\n    env_file: "${P}"\n',
				"sub/safe.env": "SAFE=1\n",
			},
		],
		[
			"escaped-line-break",
			{
				"compose.yaml": `${web}    env_file: "x\\Ny\${E:-}"\n`,
				"x y": "SAFE=1\n",
			},
		],
		[
			"version-directive",
			{
				"compose.yaml": `%YAML 1.1\n---\nservices:\n  on:\n    ${EXT}\n  yes:\n    image: busybox:1.37\n    command: ['true']\n`,
			},
		],
		[
			"extends-in-two-documents",
			{
				"compose.yaml": `${web}    extends: {file: base.yaml, service: svc}\n`,
				"base.yaml":
					"services:\n  svc:\n    extends: {file: more.yaml, service: ok}\n---\nservices:\n  svc:\n    extends: {service: hidden}\n",
				"more.yaml": `services:\n  ok:\n    image: busybox:1.37\n  hidden:\n    ${EXT}\n`,
			},
		],
		[
			"include-key",
			{
				"compose.yaml": `include:\n  - path: sub/a.yaml\n    Env_File: ../other/.env\n${web}`,
				"sub/a.yaml":
					"services:\n  more:\n    image: busybox:1.37\n    environment:\n      MARK: ${MARK}\n",
			},
		],
		[
			"folder-like-a-number",
			{
				"compose.yaml": `include:\n  - path: app/compose.yaml\n    project_directory: 1_0\n${web}`,
				"app/compose.yaml":
					"services:\n  more:\n    extends: {file: base.yaml, service: base}\n",
				"1_0/base.yaml": "services:\n  base:\n    image: busybox:1.37\n",
				"10/base.yaml":
					"services:\n  base:\n    extends: {file: ../../other/compose.yaml, service: db}\n",
			},
		],
	];

	/** The stack of a case of `LEADS_OUT`, with the links it needs. */
	function leading(name: string, files: Record<string, string>) {
		const s = stack(name, files);
		// (the included file's `.env` leads to the other folder's)
		if (name.endsWith("empty-env-list"))
			link(s, "sub/.env", "../../other/.env");
		// (the name the escape stands for; a plain file `x y` lies beside it)
		if (name.endsWith("escaped-line-break"))
			link(s, "x\u0085y", "../other/.env");
		return s;
	}

	// (neod's own check is what is under test here: Compose is not limited, so that it shows what it would follow)
	test.each(LEADS_OUT)(
		"%s: Compose takes in the other folder's file, and neod refuses it first",
		async (name, files) => {
			const s = leading(name, files);
			expect(await seen(s)).toContain(MARK);
			const refused = await gate(s, unlimited().compose);
			expect(refused.length).toBeGreaterThan(0);
			expect(refused.join("\n")).not.toContain(MARK);
		},
		10 * MINUTES,
	);

	// The acceptance test of the limit: neod's own checks are out of the way, and it alone keeps the other folder's content out.
	test.each(LEADS_OUT)(
		"%s: with the limit on and none of neod's checks, nothing of the other folder comes back",
		async (name, files) => {
			const s = leading(`limit-${name}`, files);
			let got: string;
			let failed = false;
			try {
				const { model, warnings } = await driver().compose.config(s.project, {
					interpolate: true,
				});
				got = JSON.stringify([model, warnings]);
			} catch (error) {
				failed = true;
				got = error instanceof Error ? error.message : String(error);
			}
			expect(got).not.toContain(MARK);
			// a call that failed failed at the limit, not for a reason that would prove nothing
			if (failed) expect(got).toMatch(/permission denied|outside/i);
		},
		10 * MINUTES,
	);

	test(
		"a seccomp profile that leads out of the folder is read without the limit and not with it",
		async () => {
			const s = stack("seccomp-out", {
				"compose.yaml": `${web}    security_opt: ['seccomp:p.json']\n`,
				"../other/p.json": `{"defaultAction": "SCMP_ACT_ALLOW", "comment": "${MARK}"}\n`,
			});
			link(s, "p.json", "../other/p.json");
			const up = (docker: DockerDriver) =>
				docker.compose.up(s.project, {
					pull: "never",
					build: false,
					wait: false,
					waitTimeoutS: 60,
					onLine: () => {},
				});
			await expect(up(driver())).rejects.toThrow(
				/p\.json leads to a place outside/,
			);
			expect(await driver().compose.ps(s.project)).toEqual([]);
			await up(unlimited());
			const [made] = await driver().compose.ps(s.project);
			const opts = await dockerExec("docker", [
				"inspect",
				"--format",
				"{{json .HostConfig.SecurityOpt}}",
				made?.id ?? "",
			]);
			expect(opts.stdout).toContain(MARK);
		},
		10 * MINUTES,
	);

	test(
		"a seccomp profile of any name but unconfined and builtin is a file Compose reads",
		async () => {
			const s = stack("seccomp", {
				"compose.yaml": `${web}    security_opt: ['seccomp:{p.json']\n`,
				"{p.json": '{"defaultAction": "SCMP_ACT_ALLOW"}\n',
			});
			const docker = async (args: string[]) =>
				(await dockerExec("docker", args)).stdout;
			await docker([
				"compose",
				"--project-name",
				s.project.name,
				"-f",
				join(s.dir, "compose.yaml"),
				"up",
				"--no-start",
				"--pull",
				"never",
			]);
			const id = (
				await docker([
					"ps",
					"-aq",
					"--filter",
					`label=com.docker.compose.project=${s.project.name}`,
				])
			).trim();
			const opts = await docker([
				"inspect",
				"--format",
				"{{json .HostConfig.SecurityOpt}}",
				id,
			]);
			expect(opts).toContain("SCMP_ACT_ALLOW");
		},
		10 * MINUTES,
	);

	test.each<[string, Record<string, string>]>([
		[
			"ordinary-variables",
			{
				"compose.yaml": `x-common: &common\n  restart: "no"\n${web}    <<: *common\n    env_file:\n      - \${ENV_FILE:-app.env}\n      - path: \${NOPE}\n        required: false\n      - path: local.env\n        required: false\n      - \${NAMED:-über-😀.env}\n    label_file: labels\n`,
				"app.env": "FROM_APP=1\n",
				// (the file neod writes for Compose holds this name in escapes only)
				"über-😀.env": "FROM_NAMED=1\n",
				labels: "a=b\n",
			},
		],
		[
			"ordinary-include",
			{
				"compose.yaml": `include:\n  - path: sub/a.yaml\n    project_directory: sub\n  - plain.yaml\n${web}    extends: {file: base.yaml, service: base}\n---\nservices:\n  web:\n    environment:\n      SECOND: "1"\n`,
				"base.yaml": "services:\n  base:\n    env_file: ${BASE:-base.env}\n",
				"base.env": "FROM_BASE=1\n",
				"plain.yaml": "services: {}\n",
				"sub/a.yaml":
					'services:\n  more:\n    image: busybox:1.37\n    command: ["sleep", "600"]\n    env_file: inner.env\n    environment:\n      FROM_INCLUDE: "${INNER}"\n',
				"sub/.env": "INNER=inner.env\n",
				"sub/inner.env": "FROM_INNER=1\n",
			},
		],
		[
			"ordinary-forms",
			{
				"compose.yaml": `include:
  - ./one.yaml
  - "two.yaml"
  - 01-db/compose.yaml
  - packages/@example/api/compose.yaml
  - path: [three/a.yaml, three/b.yaml]
    env_file: [./three.env]
  - path: four/a.yaml
    project_directory: "1_0"
    env_file: three.env
  - path: five/a.yaml
    project_directory: ./2_0
services:
  web:
    image: busybox:1.37
    command: ['sleep', '600']
    extends: base
  base:
    image: busybox:1.37
    command: ['sleep', '600']
    extends:
      service: common
  common:
    image: busybox:1.37
    command: ['sleep', '600']
  far:
    extends:
      file: ./01-db/common.yml
      service: "10"
`,
				"one.yaml": "services: {}\n",
				"two.yaml": "services: {}\n",
				"01-db/compose.yaml": serviceOf("db"),
				"01-db/common.yml": `services:\n  "10":\n    image: busybox:1.37\n    command: ['sleep', '600']\n    env_file: far.env\n`,
				"01-db/far.env": "FROM_FAR=1\n",
				"packages/@example/api/compose.yaml": serviceOf("api"),
				"three/a.yaml": serviceOf("three"),
				"three/b.yaml":
					'services:\n  three:\n    environment:\n      FROM_THREE: "${THREE}"\n',
				"three.env": "THREE=3\n",
				"four/a.yaml": `${serviceOf("four")}    env_file: four.env\n`,
				"1_0/four.env": "FROM_FOUR=4\n",
				"five/a.yaml": `${serviceOf("five")}    env_file: five.env\n`,
				"2_0/five.env": "FROM_FIVE=5\n",
			},
		],
	])(
		"%s: nothing is refused and it starts",
		async (name, files) => {
			const s = stack(name, files);
			expect(await gate(s, driver().compose)).toEqual([]);
			// (what Compose took from the folders neod judged)
			for (const file of name === "ordinary-forms" ? FROM : [])
				expect(await seen(s)).toContain(file);
			const lines: string[] = [];
			await driver().compose.up(s.project, {
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 60,
				onLine: (line) => lines.push(line),
			});
			const states = (await driver().compose.ps(s.project)).map((c) => c.state);
			expect(states.length).toBeGreaterThan(0);
			expect(states.every((state) => state === "running")).toBe(true);
		},
		10 * MINUTES,
	);
});
