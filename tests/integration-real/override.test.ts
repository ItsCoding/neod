import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildOverride } from "../../apps/server/src/stacks/override.js";
import type {
	ComposeModel,
	ComposeProject,
} from "../../packages/host/src/index.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import { realDockerFixture } from "./docker-fixture.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	ensureDockerHost,
	TEST_IMAGES,
} from "./docker-host.js";
import { run, skipRealHost } from "./helpers.js";

// 3.7: the generated override against Compose itself (the `!reset` / `!override` tags, the fixed neo-proxy address,
// the LAN subnets, a NAS bind that must not create its folder, a digest pin) on the dev target's Docker.

const MINUTES = 60_000;
const COMPOSE = (image: string) => `services:
  web:
    image: ${image}
    command: ["httpd", "-f", "-p", "8080"]
    networks: [back]
    ports:
      - "18080:8080"
networks:
  back: {}
`;

describe.skipIf(skipRealHost)("compose override against Docker", () => {
	beforeAll(() => {
		ensureDockerHost();
		cleanupInnerDocker();
	}, 45 * MINUTES);
	afterAll(() => cleanupInnerDocker(), 5 * MINUTES);

	const driver = createRealDocker({ exec: dockerExec, spawn: dockerSpawn });
	const busybox = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";

	async function withOverride(
		name: string,
		options: Partial<Parameters<typeof buildOverride>[0]>,
	) {
		const fixture = await realDockerFixture();
		const base = await fixture.scratchDir(name, {
			"compose.yaml": COMPOSE(busybox),
		});
		const { model } = await driver.compose.config(base, { interpolate: true });
		const built = buildOverride({
			model: model as ComposeModel,
			stackId: "abcdef123456",
			stackName: "demo",
			published: [],
			direct: null,
			lanIp: "127.0.0.1",
			lanAccess: false,
			ipFor: () => "172.30.250.20",
			subnetFor: (network) =>
				network === "back" ? "172.29.250.0/24" : "172.29.251.0/24",
			restartPolicy: "compose",
			limits: {},
			mounts: [],
			pins: {},
			...options,
		});
		expect(built.issues).toEqual([]);
		const project: ComposeProject = await fixture.scratchDir(name, {
			"compose.yaml": COMPOSE(busybox),
			"override.yaml": built.yaml,
		});
		const up = () =>
			driver.compose.up(project, {
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 60,
				onLine: () => {},
			});
		return { fixture, project, up, yaml: built.yaml };
	}

	test(
		"the project's ports are reset; a direct port binds the LAN address only; the service has its fixed neo-proxy address",
		async () => {
			const { fixture, project, up } = await withOverride("neo-t-ovr-ports", {
				published: [{ service: "web" }],
				direct: { service: "web", containerPort: 8080, hostPort: 18090 },
			});
			try {
				await up();
				const [web] = await driver.compose.ps(project);
				expect(web?.state).toBe("running");
				expect(web?.networks.map((n) => n.name).sort()).toEqual([
					"neo-proxy",
					"neo-t-ovr-ports_back",
				]);
				const published = (web?.ports ?? []).filter((p) => p.includes("->"));
				expect(published).toHaveLength(1);
				expect(published[0]).toContain("127.0.0.1:18090->8080");
				expect(published.join(" ")).not.toContain("18080");
				expect(published.join(" ")).not.toContain("0.0.0.0");
				const proxy = web?.networks.find((n) => n.name === "neo-proxy");
				expect(proxy?.ip).toBe("172.30.250.20");
				// the host reaches the service through the internal network
				const probe = run([
					"curl",
					"-s",
					"-o",
					"/dev/null",
					"-w",
					"%{http_code}",
					"--max-time",
					"10",
					"http://172.30.250.20:8080/",
				]);
				expect(probe.out).toMatch(/^[2-4]\d\d$/);
				expect(web?.labels["dev.neo.stack"]).toBe("abcdef123456");
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);

	test(
		"without a direct port nothing is published at all",
		async () => {
			const { fixture, project, up } = await withOverride("neo-t-ovr-none", {});
			try {
				await up();
				const [web] = await driver.compose.ps(project);
				expect(web?.state).toBe("running");
				expect((web?.ports ?? []).filter((p) => p.includes("->"))).toEqual([]);
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);

	test(
		"LAN access gives the project network a subnet of the pool",
		async () => {
			const { fixture, project, up } = await withOverride("neo-t-ovr-lan", {
				lanAccess: true,
			});
			try {
				await up();
				const [web] = await driver.compose.ps(project);
				const net = web?.networks.find((n) => n.name.endsWith("_back"));
				expect(net?.ip?.startsWith("172.29.250.")).toBe(true);
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);

	test(
		"a NAS bind to a missing folder fails and does not create it",
		async () => {
			const folder = "/mnt/neo/neo-t-ovr/missing";
			run(["rm", "-rf", "/mnt/neo/neo-t-ovr"]);
			const { fixture, up } = await withOverride("neo-t-ovr-nas", {
				mounts: [
					{
						service: "web",
						kind: "nas",
						source: folder,
						target: "/nas",
						readOnly: true,
					},
				],
			});
			try {
				await expect(up()).rejects.toThrow();
				expect(run(["test", "-e", folder]).status).not.toBe(0);
				expect(run(["test", "-e", "/mnt/neo/neo-t-ovr"]).status).not.toBe(0);
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);

	test(
		"a digest pin replaces the image in the resolved model",
		async () => {
			const pinned = TEST_IMAGES.busybox?.pinned ?? "";
			expect(pinned).toContain("@sha256:");
			const { fixture, project, yaml } = await withOverride("neo-t-ovr-pin", {
				pins: { web: pinned },
			});
			try {
				expect(yaml).toContain(pinned);
				const { model } = await driver.compose.config(project, {
					interpolate: true,
				});
				expect((model.services.web as { image: string }).image).toBe(pinned);
			} finally {
				await fixture.cleanup();
			}
		},
		10 * MINUTES,
	);
});
