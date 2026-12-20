import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { envFileLine } from "../../apps/server/src/stacks/envfile.js";
import { HOSTILE_VALUES } from "../../apps/server/src/stacks/hostile-values.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import { realDockerFixture } from "./docker-fixture.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	ensureDockerHost,
} from "./docker-host.js";
import { skipRealHost } from "./helpers.js";

// 3.6: the escaping of `envFileLine` against Compose itself. Every hostile value goes into an env file, a service reads
// it as `${KEY}`, and `docker compose config` must give the original back. (`config` writes a literal `$` as `$$`, so
// that is undone before comparing; a value that Compose interpolated or cut would differ.)

const MINUTES = 60_000;

describe.skipIf(skipRealHost)("env file escaping against Compose", () => {
	beforeAll(() => {
		ensureDockerHost();
		cleanupInnerDocker();
	}, 45 * MINUTES);
	afterAll(() => cleanupInnerDocker(), 5 * MINUTES);

	test(
		"every hostile value comes back exactly through docker compose config",
		async () => {
			const fixture = await realDockerFixture();
			try {
				const keys = Object.keys(HOSTILE_VALUES);
				const compose = [
					"services:",
					"  a:",
					"    image: busybox:1.37",
					'    command: ["true"]',
					"    environment:",
					...keys.map((k) => `      ${k}: \${${k}}`),
					"",
				].join("\n");
				const envText = keys
					.map((k) => `${envFileLine(k, HOSTILE_VALUES[k] as string)}\n`)
					.join("");
				const project = await fixture.scratchDir("neo-t-envfile", {
					"compose.yaml": compose,
					"stack.env": envText,
				});
				const driver = createRealDocker({
					exec: dockerExec,
					spawn: dockerSpawn,
				});
				const { model, warnings } = await driver.compose.config(
					{
						name: "neo-t-envfile",
						directory: project.directory,
						files: [`${project.directory}/compose.yaml`],
						envFiles: [`${project.directory}/stack.env`],
					},
					{ interpolate: true },
				);
				expect(warnings).toEqual([]);
				const got = (
					model.services.a as { environment: Record<string, string> }
				).environment;
				for (const key of keys) {
					const value = (got[key] ?? "").replaceAll("$$", "$");
					expect(value === HOSTILE_VALUES[key], key).toBe(true);
				}
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);

	test(
		"several env files: the later one wins, so neo's values override the project's .env",
		async () => {
			const fixture = await realDockerFixture();
			try {
				const project = await fixture.scratchDir("neo-t-envorder", {
					"compose.yaml":
						'services:\n  a:\n    image: busybox:1.37\n    command: ["true"]\n    environment:\n      V: ${V}\n      W: ${W}\n',
					".env": "V=from-dotenv\nW=only-dotenv\n",
					"stack.env": `${envFileLine("V", "from-neo")}\n`,
				});
				const driver = createRealDocker({
					exec: dockerExec,
					spawn: dockerSpawn,
				});
				const { model } = await driver.compose.config(
					{
						name: "neo-t-envorder",
						directory: project.directory,
						files: [`${project.directory}/compose.yaml`],
						// D3: --env-file disables the implicit .env, so it is listed first
						envFiles: [
							`${project.directory}/.env`,
							`${project.directory}/stack.env`,
						],
					},
					{ interpolate: true },
				);
				expect(
					(model.services.a as { environment: Record<string, string> })
						.environment,
				).toEqual({ V: "from-neo", W: "only-dotenv" });
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);
});
