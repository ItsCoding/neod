import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { externalInventory } from "../../apps/server/src/stacks/analyze.js";
import { refusedPaths, riskFlags } from "../../apps/server/src/stacks/risk.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	ensureDockerHost,
} from "./docker-host.js";
import { container, skipRealHost } from "./helpers.js";

// The D7/D8 gate against the model Compose itself produces (G1 review C-1, I-2): anchors, merge keys, `extends`,
// `include`, `!override`, an interpolated source and a local volume with `o: bind` all end up in `docker compose config`,
// and the gate must see the bind in each. The clean file is the guard against false positives of the key allow-list:
// the real output of Compose 5.7 for an ordinary file must give no flag.

const MINUTES = 60_000;

const HEAD =
	"services:\n  a:\n    image: busybox:1.37\n    command: ['true']\n";

describe.skipIf(skipRealHost)(
	"compose policy against real Compose output",
	() => {
		beforeAll(() => {
			ensureDockerHost();
			cleanupInnerDocker();
		}, 45 * MINUTES);
		afterAll(() => cleanupInnerDocker(), 5 * MINUTES);

		async function judge(
			name: string,
			files: Record<string, string>,
			opts: { env?: string; compose?: string[] } = {},
		) {
			// The project lives where stacks do (/srv/stacks), not under /var/lib/neo where the test fixtures are: the
			// policy refuses binds there, and the relative paths of the model resolve against this folder.
			const dir = `/srv/stacks/${name}`;
			const local = mkdtempSync(join(tmpdir(), "neo-policy-"));
			try {
				for (const [file, text] of Object.entries({
					...files,
					...(opts.env ? { "stack.env": opts.env } : {}),
				}))
					writeFileSync(join(local, file), text);
				execFileSync("docker", ["exec", container, "mkdir", "-p", dir]);
				execFileSync("docker", ["cp", `${local}/.`, `${container}:${dir}`]);
				execFileSync("docker", [
					"exec",
					container,
					"chown",
					"-R",
					"neo:neo",
					dir,
				]);
				const project = { directory: dir };
				const driver = createRealDocker({
					exec: dockerExec,
					spawn: dockerSpawn,
				});
				const { model } = await driver.compose.config(
					{
						name,
						directory: project.directory,
						files: (opts.compose ?? ["compose.yaml"]).map(
							(f) => `${project.directory}/${f}`,
						),
						envFiles: opts.env ? [`${project.directory}/stack.env`] : [],
					},
					{ interpolate: true },
				);
				const existing = await externalInventory(model, driver);
				return {
					model,
					flags: riskFlags(model, project.directory, undefined, existing),
					codes: [
						...new Set(
							riskFlags(model, project.directory, undefined, existing).map(
								(f) => f.code,
							),
						),
					].sort(),
					refused: refusedPaths(
						model,
						project.directory,
						undefined,
						undefined,
						existing,
					).map((i) => i.code),
				};
			} finally {
				rmSync(local, { recursive: true, force: true });
				execFileSync("docker", ["exec", container, "rm", "-rf", dir]);
			}
		}

		const SOCKET = ["bind_outside_roots", "docker_socket"];

		test(
			"an ordinary file (ports, healthcheck, depends_on, named volume, networks, limits) has no flag",
			async () => {
				const clean = `services:
  web:
    image: busybox:1.37
    command: ['true']
    ports: []
    environment:
      A: "1"
    healthcheck:
      test: ['CMD', 'true']
      interval: 30s
    depends_on: [db]
    volumes: [data:/data, ./conf:/conf:ro]
    networks: [back]
    restart: unless-stopped
    user: "1000:1000"
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    labels: {a: b}
    deploy:
      resources:
        limits: {cpus: '0.5', memory: 64M}
  db:
    image: busybox:1.37
    command: ['true']
    networks: [back]
volumes:
  data: {}
networks:
  back: {}
`;
				const got = await judge("neo-t-pol-clean", { "compose.yaml": clean });
				expect({ codes: got.codes, refused: got.refused }).toEqual({
					codes: [],
					refused: [],
				});
			},
			10 * MINUTES,
		);

		test(
			"a bind hidden behind an anchor and a merge key is found",
			async () => {
				const text = `x-base: &base
  volumes:
    - type: bind
      source: /run
      target: /hostrun
services:
  a:
    <<: *base
    image: busybox:1.37
    command: ['true']
`;
				expect(
					(await judge("neo-t-pol-anchor", { "compose.yaml": text })).codes,
				).toEqual(SOCKET);
			},
			10 * MINUTES,
		);

		test(
			"a bind from an extended service and from an included file is found",
			async () => {
				const base = `services:\n  base:\n    image: busybox:1.37\n    command: ['true']\n    volumes: ['/run:/hostrun']\n`;
				const extended = await judge("neo-t-pol-extends", {
					"compose.yaml": `services:\n  a:\n    extends:\n      file: base.yaml\n      service: base\n`,
					"base.yaml": base,
				});
				expect(extended.codes).toEqual(SOCKET);
				const included = await judge("neo-t-pol-include", {
					"compose.yaml": `include:\n  - base.yaml\n${HEAD}`,
					"base.yaml": base,
				});
				expect(included.codes).toEqual(SOCKET);
			},
			10 * MINUTES,
		);

		test(
			"!override and !reset in a second file: the merged model decides",
			async () => {
				const first = `${HEAD}    volumes: ['./safe:/safe']\n`;
				const over = await judge(
					"neo-t-pol-override",
					{
						"compose.yaml": first,
						"extra.yaml": `services:\n  a:\n    volumes: !override\n      - /run:/hostrun\n`,
					},
					{ compose: ["compose.yaml", "extra.yaml"] },
				);
				expect(over.codes).toEqual(SOCKET);
				const reset = await judge(
					"neo-t-pol-reset",
					{
						"compose.yaml": `${HEAD}    volumes: ['/run:/hostrun']\n`,
						"extra.yaml": `services:\n  a:\n    volumes: !reset []\n`,
					},
					{ compose: ["compose.yaml", "extra.yaml"] },
				);
				expect(reset.codes).toEqual([]);
			},
			10 * MINUTES,
		);

		test(
			"a source built from a variable is judged by its value",
			async () => {
				const text = `${HEAD}    volumes: ['\${HOSTDIR}:/h']\n`;
				const got = await judge(
					"neo-t-pol-var",
					{ "compose.yaml": text },
					{ env: "HOSTDIR=/run\n" },
				);
				expect(got.codes).toEqual(SOCKET);
				const refused = await judge(
					"neo-t-pol-var2",
					{ "compose.yaml": text },
					{ env: "HOSTDIR=/etc\n" },
				);
				expect(refused.refused).toEqual(["refused-path"]);
			},
			10 * MINUTES,
		);

		test(
			"a local volume with o=bind to /run, /etc and a relative device",
			async () => {
				const volume = (device: string, o = "bind") =>
					`${HEAD}    volumes: ['vol:/v']\nvolumes:\n  vol:\n    driver_opts:\n      type: none\n      o: ${o}\n      device: ${device}\n`;
				expect(
					(await judge("neo-t-pol-vol1", { "compose.yaml": volume("/run") }))
						.codes,
				).toEqual(SOCKET);
				expect(
					(
						await judge("neo-t-pol-vol2", {
							"compose.yaml": volume("/run", "rbind,ro"),
						})
					).codes,
				).toEqual(SOCKET);
				expect(
					(await judge("neo-t-pol-vol3", { "compose.yaml": volume("/etc") }))
						.refused,
				).toEqual(["refused-path"]);
				expect(
					(
						await judge("neo-t-pol-vol4", {
							"compose.yaml": volume("/srv/../var/run"),
						})
					).codes,
				).toEqual(SOCKET);
			},
			10 * MINUTES,
		);

		test(
			"namespaces, build inputs and networks as Compose normalises them",
			async () => {
				const hostile = `services:
  a:
    image: busybox:1.37
    command: ['true']
    network_mode: container:other
    pid: container:other
    volumes_from: ['container:other']
    device_cgroup_rules: ['b *:* rmw']
    security_opt: ['systempaths=unconfined']
  b:
    build:
      context: .
      additional_contexts:
        k: /var/lib/neo
`;
				const got = await judge("neo-t-pol-hostile", {
					"compose.yaml": hostile,
				});
				expect(got.codes).toEqual([
					"bind_outside_roots",
					"devices",
					"security_opt_unconfined",
					"shares_namespace",
				]);
				expect(got.refused).toEqual(["refused-path"]);
				const nets = await judge("neo-t-pol-nets", {
					"compose.yaml": `${HEAD}    networks: [n, neo-proxy]\nnetworks:\n  n:\n    enable_ipv6: true\n    ipam:\n      config:\n        - subnet: 10.99.0.0/24\n        - subnet: fd00:1::/64\n  neo-proxy:\n    external: true\n`,
				});
				expect(nets.codes).toEqual(["network_driver"]);
				// the declaration of neo-proxy, the service that joins it, and (neo-proxy exists on the host) its subnet in the proxy pool
				expect(new Set(nets.refused)).toEqual(new Set(["network-policy"]));
				expect(nets.refused.length).toBeGreaterThanOrEqual(2);
			},
			10 * MINUTES,
		);

		const driverNow = () =>
			createRealDocker({ exec: dockerExec, spawn: dockerSpawn });

		test(
			"the frozen model (G1-2 C-3): Compose reads its own interpolated output back to the same model",
			async () => {
				const text = `services:
  web:
    image: busybox:1.37
    command: ['sh', '-c', 'echo \${PRICE} $$HOME']
    env_file: app.env
    environment:
      A: "\${GREETING:-hi}"
    volumes: ['./data:/data', 'vol:/v']
    labels:
      dollar: "cost $$5"
volumes:
  vol: {}
`;
				const got = await judge(
					"neo-t-pol-frozen",
					{ "compose.yaml": text, "app.env": "SECRET=a$$b\nPLAIN=1\n" },
					{ env: "PRICE=7\nGREETING=hello\n" },
				);
				const frozen = JSON.stringify(got.model);
				const dir = "/srv/stacks/neo-t-pol-frozen2";
				const local = mkdtempSync(join(tmpdir(), "neo-frozen-"));
				try {
					writeFileSync(join(local, "frozen.json"), frozen);
					writeFileSync(join(local, "frozen.env"), "");
					execFileSync("docker", ["exec", container, "mkdir", "-p", dir]);
					execFileSync("docker", ["cp", `${local}/.`, `${container}:${dir}`]);
					const again = await driverNow().compose.config(
						{
							name: "neo-t-pol-frozen",
							directory: dir,
							files: [`${dir}/frozen.json`],
							envFiles: [`${dir}/frozen.env`],
						},
						{ interpolate: true },
					);
					expect(again.model.services).toEqual(got.model.services);
					expect(again.model.volumes).toEqual(got.model.volumes);
				} finally {
					rmSync(local, { recursive: true, force: true });
					execFileSync("docker", ["exec", container, "rm", "-rf", dir]);
				}
			},
			10 * MINUTES,
		);

		test(
			"external networks and volumes are judged by what exists (G1-2 I-5)",
			async () => {
				const docker = driverNow();
				const names = {
					lan: "neo-t-ext-lan",
					other: "neo-t-ext-other",
					vol: "neo-t-ext-sock",
				};
				try {
					await docker.createNetwork({
						name: names.lan,
						subnet: "172.29.77.0/24",
						internal: false,
						labels: {},
					});
					await docker.createNetwork({
						name: names.other,
						subnet: "172.21.77.0/24",
						internal: false,
						labels: { "com.docker.compose.project": "someone-else" },
					});
					await docker.createVolume({
						name: names.vol,
						driver: "local",
						options: { type: "none", o: "bind", device: "/run" },
						labels: {},
					});
					const joins = (net: string) =>
						`${HEAD}    networks: [n]\nnetworks:\n  n:\n    external: true\n    name: ${net}\n`;
					const lan = await judge("neo-t-pol-extlan", {
						"compose.yaml": joins(names.lan),
					});
					expect(lan.refused).toContain("network-policy");
					const other = await judge("neo-t-pol-extother", {
						"compose.yaml": joins(names.other),
					});
					expect(other.refused).toEqual(["network-policy"]);
					const vol = await judge("neo-t-pol-extvol", {
						// not `v`: Compose reads `v:/v` as a Windows drive and the volume never shows in the model
						"compose.yaml": `${HEAD}    volumes: ['vol:/v']\nvolumes:\n  vol:\n    external: true\n    name: ${names.vol}\n`,
					});
					expect(vol.codes).toEqual(SOCKET);
				} finally {
					for (const net of [names.lan, names.other])
						await docker.removeNetwork(net).catch(() => {});
					await docker.removeVolume(names.vol).catch(() => {});
				}
			},
			10 * MINUTES,
		);

		test(
			"nested writable binds, links, log drivers and /etc as Compose normalises them (G1-2 C-3, I-6, I-7)",
			async () => {
				const nested = await judge("neo-t-pol-nested", {
					"compose.yaml": `services:
  a:
    image: busybox:1.37
    command: ['true']
    volumes: ['./w:/w']
  b:
    image: busybox:1.37
    command: ['true']
    volumes: ['./w/x:/x']
`,
				});
				expect(
					nested.flags.filter((f) => f.detail.startsWith("nested:")),
				).toHaveLength(1);
				const logging = await judge("neo-t-pol-log", {
					"compose.yaml": `${HEAD}    logging:\n      driver: syslog\n      options:\n        syslog-address: udp://192.168.1.9:514\n`,
				});
				expect(logging.codes).toEqual(["network_driver"]);
				const etc = (mode: string) =>
					`${HEAD}    volumes: ['/etc/letsencrypt:/le${mode}']\n`;
				expect(
					(await judge("neo-t-pol-etc1", { "compose.yaml": etc("") })).refused,
				).toEqual(["refused-path"]);
				const ro = await judge("neo-t-pol-etc2", {
					"compose.yaml": etc(":ro"),
				});
				expect(ro.refused).toEqual([]);
				expect(ro.codes).toEqual(["bind_outside_roots"]);
				expect(
					(
						await judge("neo-t-pol-etc3", {
							"compose.yaml": `${HEAD}    volumes: ['/var/lib:/l:ro']\n`,
						})
					).refused,
				).toEqual(["refused-path"]);
			},
			10 * MINUTES,
		);
	},
);
