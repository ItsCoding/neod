import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	listTemplateFiles,
	TEMPLATE_IDS,
	type TemplateId,
	templateDir,
} from "../../apps/server/src/apps/templates.js";
import { cleanupInnerDocker, ensureDockerHost } from "./docker-host.js";
import { container, ok, run, skipRealHost } from "./helpers.js";

// The templates of the app builder (spec 1) against the real thing: on Node 26 (`node:26-alpine`, as the images use)
// `npm ci && npm test && npm run build`, then the production image is built, started, and `GET /health` answers 200 on
// port 3000. Needs the internet (npm registry, Docker Hub); the unit test templates.test.ts checks the contract's files.

const FILLED: TemplateId[] = TEMPLATE_IDS.filter((id) => id !== "blank");
const REMOTE = `/var/tmp/neo-app-templates-${process.pid}`;
const NAME = (id: string) => `neo-t-tpl-${id}`;

describe.skipIf(skipRealHost)("app templates", () => {
	let work = "";

	beforeAll(async () => {
		ensureDockerHost();
		work = mkdtempSync(join(tmpdir(), "neo-app-templates-"));
		ok(["mkdir", "-p", REMOTE]);
		for (const id of FILLED) {
			// Only what a new app gets: no node_modules or dist from a developer's own `npm install`.
			for (const file of await listTemplateFiles(id)) {
				const to = join(work, id, file.path);
				mkdirSync(dirname(to), { recursive: true });
				copyFileSync(join(templateDir(id), file.path), to);
			}
		}
		const cp = spawnSync("docker", [
			"cp",
			`${work}/.`,
			`${container}:${REMOTE}`,
		]);
		expect(cp.status).toBe(0);
		// on a fresh target `ensureDockerHost` installs neod first: the time its neighbours give that
	}, 45 * 60_000);

	afterAll(() => {
		for (const id of FILLED) run(["docker", "rmi", "-f", NAME(id)]);
		cleanupInnerDocker();
		run(["rm", "-rf", REMOTE]);
		if (work) rmSync(work, { recursive: true, force: true });
	});

	for (const id of FILLED) {
		it(`${id}: npm ci, npm test and npm run build on Node 26`, () => {
			const r = run(
				[
					"docker",
					"run",
					"--rm",
					"--name",
					`${NAME(id)}-npm`,
					"-v",
					`${REMOTE}/${id}:/app`,
					"-w",
					"/app",
					"node:26-alpine",
					"sh",
					"-ec",
					"npm ci && npm test && npm run build",
				],
				undefined,
				600_000,
			);
			expect(r.status, `${r.out}\n${r.err}`).toBe(0);
		}, 700_000);

		it(`${id}: the image builds, starts and answers GET /health with 200 on port 3000`, async () => {
			ok(["docker", "build", "-t", NAME(id), `${REMOTE}/${id}`]);
			ok(["docker", "run", "-d", "--name", NAME(id), NAME(id)]);
			let status = -1;
			for (let attempt = 0; attempt < 30 && status !== 0; attempt += 1) {
				status = run([
					"docker",
					"exec",
					NAME(id),
					"wget",
					"-q",
					"-O",
					"/dev/null",
					"http://127.0.0.1:3000/health",
				]).status;
				if (status !== 0) await new Promise((r) => setTimeout(r, 1000));
			}
			expect(status, run(["docker", "logs", NAME(id)]).out).toBe(0);
		}, 600_000);
	}
});
