import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { spawn as SpawnPty } from "@lydell/node-pty";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { devCompose } from "../../apps/server/src/apps/compose.js";
import { appNetworkName } from "../../apps/server/src/apps/contract.js";
import { previewAddressOf } from "../../apps/server/src/apps/network.js";
import {
	containerShellArgs,
	withContainerShells,
} from "../../packages/host/src/container-shell.js";
import type { DockerDriver } from "../../packages/host/src/ports.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	ensureDockerHost,
	innerDocker,
	TEST_IMAGES,
} from "./docker-host.js";
import { container, ok, root, run, skipRealHost } from "./helpers.js";

// node-pty is a dependency of packages/host, not of the root: it is loaded from there
const spawnPty = createRequire(join(root, "packages/host/package.json"))(
	"@lydell/node-pty",
).spawn as typeof SpawnPty;

// What the app builder asks of a real Docker (fix round 1, finding A3-I2): the dev stack as Docker makes it from the generated
// compose file (the `init` service, the limits, the own network, `init: true`, a container that stays up when the dev server
// ends), `docker exec` with its timeout killing the whole process tree, and a shell in a container under a pty. The dev
// stack runs on `node:26-alpine`, which the inner Docker pulls (the same need as app-templates.test.ts).

const REMOTE = "/var/tmp/neo-t-app-builder";
const APP = "neo-t-hello";
const NETWORK = appNetworkName(APP);
const DEV = `${APP}-dev`;
const DEV_CONTAINER = `${DEV}-dev-1`;
const BUSYBOX = "neo-t-app-busybox";

const docker: DockerDriver = createRealDocker({
	exec: dockerExec,
	spawn: dockerSpawn,
});

const innerNeo = (args: string[]) => innerDocker(args, "neo");

describe.skipIf(skipRealHost)("the app builder on a real Docker", () => {
	let uid = 0;
	let gid = 0;
	let previewIp = "";

	beforeAll(async () => {
		ensureDockerHost();
		uid = Number(ok(["id", "-u", "neo"]).trim());
		gid = Number(ok(["id", "-g", "neo"]).trim());
		ok(["mkdir", "-p", `${REMOTE}/${APP}`]);
		ok(["chown", "-R", "neo:neo", REMOTE]);
		// the blank template's dev script: it ends at once, and the container has to stay up all the same
		ok([
			"sh",
			"-c",
			`printf '%s' '{"name":"hello","scripts":{"dev":"echo scaffold me"}}' > ${REMOTE}/${APP}/package.json && chown neo:neo ${REMOTE}/${APP}/package.json`,
		]);
		innerNeo([
			"network",
			"create",
			"--label",
			"dev.neo.managed=1",
			"--label",
			`dev.neo.app.network=${APP}`,
			NETWORK,
		]);
		const net = (await docker.networks()).find((n) => n.name === NETWORK);
		previewIp = previewAddressOf(net as NonNullable<typeof net>);
		const compose = devCompose(APP, `${REMOTE}/${APP}`, uid, gid, previewIp);
		const local = spawnSync(
			"docker",
			["exec", "-i", container, "sh", "-c", `cat > ${REMOTE}/compose.yaml`],
			{ input: compose },
		);
		expect(local.status).toBe(0);
		innerNeo([
			"compose",
			"-p",
			DEV,
			"-f",
			`${REMOTE}/compose.yaml`,
			"up",
			"-d",
			"--wait",
		]);
		innerNeo([
			"run",
			"-d",
			"--init",
			"--label",
			"neo.test=1",
			"--name",
			BUSYBOX,
			TEST_IMAGES.busybox?.tag ?? "busybox:1.37",
			"sleep",
			"3600",
		]);
	}, 600_000);

	afterAll(() => {
		run(
			[
				"docker",
				"compose",
				"-p",
				DEV,
				"-f",
				`${REMOTE}/compose.yaml`,
				"down",
				"-v",
				"--remove-orphans",
			],
			"neo",
		);
		run(["docker", "network", "rm", NETWORK]);
		run(["rm", "-rf", REMOTE]);
		cleanupInnerDocker();
	});

	const dev = async () => {
		const found = (await docker.containers({ all: true })).find(
			(c) => c.name === DEV_CONTAINER,
		);
		expect(found, "the dev container").toBeDefined();
		return found as NonNullable<typeof found>;
	};

	describe("the dev stack from the generated compose file", () => {
		it("runs, and stays up although the dev server ended at once (the blank template)", async () => {
			expect((await dev()).state).toBe("running");
			const logs = innerNeo(["logs", DEV_CONTAINER]);
			expect(logs).toContain("scaffold me");
			expect(logs).toContain("the dev server is not running");
		});

		it("the init service chowned both volumes and exited 0, and the dev server's user owns them", async () => {
			expect(
				innerNeo([
					"inspect",
					"-f",
					"{{.State.ExitCode}}",
					`${DEV}-init-1`,
				]).trim(),
			).toBe("0");
			const owner = innerNeo([
				"exec",
				DEV_CONTAINER,
				"stat",
				"-c",
				"%u:%g",
				"/app/node_modules",
				"/npm-cache",
			]);
			expect(owner.trim().split("\n")).toEqual([
				`${uid}:${gid}`,
				`${uid}:${gid}`,
			]);
		});

		it("is on the network of its own at its address and on no other; the init service has no network", async () => {
			const c = await dev();
			expect(c.networks).toEqual([{ name: NETWORK, ip: previewIp }]);
			expect(
				innerNeo([
					"inspect",
					"-f",
					"{{.HostConfig.NetworkMode}}",
					`${DEV}-init-1`,
				]).trim(),
			).toBe("none");
		});

		it("has the limits, an init, no privileges, and says so the way the proof reads it", async () => {
			expect(
				innerNeo([
					"inspect",
					"-f",
					"{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.Init}}",
					DEV_CONTAINER,
				]).trim(),
			).toBe("2147483648 2000000000 512 true");
			const c = await docker.container((await dev()).id);
			expect(c?.security).toEqual({
				privileged: false,
				capAdd: [],
				networkMode: NETWORK,
				pidMode: "",
				ipcMode: expect.stringMatching(/^(private|shareable|)$/),
				utsMode: "",
				usernsMode: "",
				devices: [],
				securityOpt: [],
				user: `${uid}:${gid}`,
			});
			// the only host path is the app folder; the two volumes are plain
			expect(
				(c?.mounts ?? []).map((m) => `${m.type}:${m.target}`).sort(),
			).toEqual(["bind:/app", "volume:/app/node_modules", "volume:/npm-cache"]);
			for (const v of (await docker.volumes()).filter((v) =>
				v.name.startsWith(`${DEV}_`),
			)) {
				expect(v.driver).toBe("local");
				expect(v.options).toEqual({});
			}
		});

		it("a command that runs past its timeout is killed with everything it started, and the init reaps", async () => {
			const c = await dev();
			const started = Date.now();
			const result = await docker.exec({
				container: c.id,
				argv: ["sh", "-c", "sleep 300 & sleep 301 & wait"],
				timeoutMs: 2000,
				maxBytes: 4096,
			});
			expect(result.timedOut).toBe(true);
			expect(result.code).toBe(137);
			expect(Date.now() - started).toBeLessThan(15_000);
			const processes = innerNeo(["exec", DEV_CONTAINER, "ps"]);
			expect(processes).not.toMatch(/sleep 30[01]/);
			// PID 1 is the init Docker put there
			expect(processes).toMatch(/^\s*1\s.*docker-init/m);
		}, 60_000);

		it("a command that ends keeps its exit code and both streams, and ends at once", async () => {
			const c = await dev();
			const started = Date.now();
			const result = await docker.exec({
				container: c.id,
				argv: ["sh", "-c", "echo out; echo err >&2; exit 7"],
				timeoutMs: 30_000,
				maxBytes: 4096,
			});
			expect(result).toMatchObject({
				code: 7,
				stdout: "out\n",
				stderr: "err\n",
				timedOut: false,
			});
			expect(Date.now() - started).toBeLessThan(10_000);
		});

		it("runs as the app's user in /app", async () => {
			const c = await dev();
			const result = await docker.exec({
				container: c.id,
				argv: ["sh", "-c", "id -u; pwd; touch /app/from-exec && echo wrote"],
				timeoutMs: 30_000,
				maxBytes: 4096,
			});
			expect(result.stdout.split("\n")).toEqual([
				String(uid),
				"/app",
				"wrote",
				"",
			]);
		});
	});

	describe("docker exec on any container", () => {
		it("kills the tree at the timeout on busybox too, and the refusals are told", async () => {
			const id = (await docker.containers()).find((c) => c.name === BUSYBOX)
				?.id as string;
			const result = await docker.exec({
				container: id,
				argv: ["sh", "-c", "sleep 400 & sleep 401 & wait"],
				timeoutMs: 1500,
				maxBytes: 4096,
			});
			expect(result).toMatchObject({ timedOut: true, code: 137 });
			expect(innerNeo(["exec", BUSYBOX, "ps"])).not.toMatch(/sleep 40[01]/);
			await docker.containerAction(id, "stop");
			await expect(
				docker.exec({
					container: id,
					argv: ["true"],
					timeoutMs: 5000,
					maxBytes: 1024,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				docker.exec({
					container: "f".repeat(64),
					argv: ["true"],
					timeoutMs: 5000,
					maxBytes: 1024,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await docker.containerAction(id, "start");
		}, 60_000);
	});

	describe("a shell in a container under a pty", () => {
		it("opens, echoes what is typed, and the session ends with the shell", async () => {
			const found = (await docker.containers()).find((c) => c.name === BUSYBOX);
			const target = (found?.id ?? "").slice(0, 12);
			// the driver runs on the Mac and docker inside the target: the pty runs `docker exec -it` in there
			const driver = withContainerShells({
				inner: {
					ensure: async () => {},
					list: async () => [],
					adopt: async () => {},
					attach: async () => {
						throw new Error("inner");
					},
					kill: async () => {},
					capture: async () => "",
					targets: async () => [
						{ id: "host", label: "This host", kind: "host" },
					],
				},
				docker,
				spawnShell: (id, size) =>
					spawnPty(
						"docker",
						[
							"exec",
							"-it",
							"-u",
							"neo",
							container,
							"docker",
							...containerShellArgs(id),
						],
						{
							name: "xterm-256color",
							cols: size.cols,
							rows: size.rows,
							env: { ...process.env, TERM: "xterm-256color" } as Record<
								string,
								string
							>,
							encoding: null,
						},
					),
			});
			const targets = await driver.targets?.();
			expect(targets).toContainEqual({
				id: target,
				label: BUSYBOX,
				kind: "container",
			});
			await driver.ensure({ id: "real-shell-1", target });
			const attachment = await driver.attach("real-shell-1", {
				target,
				mode: "control",
				cols: 100,
				rows: 30,
			});
			let output = "";
			let exited: number | null | undefined;
			attachment.onData((chunk) => {
				output += Buffer.from(chunk).toString("utf8");
			});
			attachment.onExit((code) => {
				exited = code;
			});
			attachment.write("echo shell-$((20+22)) && exit 3\n");
			for (let i = 0; i < 100 && exited === undefined; i++)
				await new Promise((done) => setTimeout(done, 100));
			expect(output).toContain("shell-42");
			expect(exited).not.toBeUndefined();
			attachment.close();
			await driver.drain?.();
		}, 60_000);
	});
});

// Fix round 2 (finding N1): the `app.archive` job runs in a transient unit with `RestrictSUIDSGID=yes`, which fails any chmod
// that sets setuid or setgid. The target has no Node, so the job's code cannot run here (its chmod calls are checked by a spy in
// app-archive.test.ts); what this proves, in a unit with the same sandbox properties as `SystemdRunner` gives a job, is that the
// filter is on, that the extraction the job does (`tar --no-same-permissions` under umask 002 into a stage inside a setgid folder)
// passes it for an archive full of special bits, and what modes come out.
describe.skipIf(skipRealHost)(
	"the unpack step in a job unit (RestrictSUIDSGID)",
	() => {
		// not under /var/tmp: PrivateTmp=yes hides it from the unit
		const DIR = "/srv/neo-t-archive";
		const unit = (script: string) =>
			run([
				"systemd-run",
				"--system",
				"--no-ask-password",
				"--quiet",
				"--collect",
				"--wait",
				"--pipe",
				"--uid=nobody",
				"--gid=nogroup",
				`--working-directory=${DIR}`,
				"--property=UMask=0077",
				"--property=NoNewPrivileges=yes",
				"--property=ProtectSystem=strict",
				"--property=ProtectHome=yes",
				"--property=PrivateTmp=yes",
				`--property=ReadWritePaths=${DIR}`,
				"--property=ProtectKernelTunables=yes",
				"--property=ProtectControlGroups=yes",
				"--property=RestrictSUIDSGID=yes",
				"--property=LockPersonality=yes",
				"--property=PrivateNetwork=yes",
				"--property=RestrictAddressFamilies=AF_UNIX",
				"--property=CapabilityBoundingSet=",
				"--property=SystemCallFilter=@system-service",
				"--property=SystemCallErrorNumber=EPERM",
				"--property=RestrictNamespaces=yes",
				"--",
				"sh",
				"-c",
				script,
			]);

		beforeAll(() => {
			ok([
				"sh",
				"-c",
				// an archive as pack makes it: the app folder with a setgid folder, a sticky folder and a setuid file
				`rm -rf ${DIR} && mkdir -p ${DIR}/src/hello/src ${DIR}/src/hello/tmp ${DIR}/apps && ` +
					`touch ${DIR}/src/hello/tool ${DIR}/src/hello/src/App.tsx && ` +
					`chmod 2775 ${DIR}/src/hello ${DIR}/src/hello/src && chmod 1777 ${DIR}/src/hello/tmp && chmod 4755 ${DIR}/src/hello/tool && ` +
					`tar -czf ${DIR}/hello.tar.gz -C ${DIR}/src hello && ` +
					// the apps folder of the stacks layout: owned by the job's user, setgid
					`chown nobody:nogroup ${DIR} ${DIR}/apps && chmod 2775 ${DIR}/apps`,
			]);
		});
		afterAll(() => {
			run(["rm", "-rf", DIR]);
		});

		it("the unit refuses chmod with the setgid bit and allows one without", () => {
			const refused = unit(`mkdir ${DIR}/apps/a && chmod 2775 ${DIR}/apps/a`);
			expect(refused.status).not.toBe(0);
			expect(`${refused.out}${refused.err}`).toMatch(/not permitted/i);
			// (GNU chmod keeps a folder's setgid bit when the mode has no more than four digits, so 00775 asks for none)
			expect(
				unit(`mkdir ${DIR}/apps/b && chmod 00775 ${DIR}/apps/b`).status,
			).toBe(0);
		});

		it("tar under umask 002 extracts an archive with setgid, sticky and setuid entries; folders keep the setgid bit of the parent", () => {
			const stage = `${DIR}/apps/.neo-load-hello-1`;
			const extracted = unit(
				`mkdir -m 700 ${stage} && umask 002 && tar -xzf ${DIR}/hello.tar.gz -C ${stage} --no-same-owner --no-same-permissions`,
			);
			expect(extracted.status, extracted.err).toBe(0);
			const modes = ok([
				"stat",
				"-c",
				"%a %n",
				`${stage}/hello`,
				`${stage}/hello/src`,
				`${stage}/hello/tmp`,
				`${stage}/hello/tool`,
			]);
			// folders 0775 with the parent's setgid bit (tar asks for neither), nothing sticky, no setuid file
			expect(modes).toContain(`2775 ${stage}/hello\n`);
			expect(modes).toContain(`2775 ${stage}/hello/src\n`);
			expect(modes).not.toMatch(/^[14]\d{3} /m);
			expect(modes).toMatch(/^(2?775|2?755|2?777|\d{3}) .*\/tool$/m);
		});
	},
);
