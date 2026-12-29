import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	BoxConnection,
	type BoxState,
} from "../../packages/host/src/box/connection.js";
import { scanOnBox } from "../../packages/host/src/box/remote-disk.js";
import { sshTransport } from "../../packages/host/src/box/transport.js";
import type { DiskScanProgress } from "../../packages/shared/src/index.js";
import { releaseTarball, skipRealHost } from "./helpers.js";
import {
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// The Disk app's scan of a second box over REAL ssh: box 2 is the second dev-target container with the worker role of the
// installer (a real sshd, the forced agent of the release, the real neo-helper in its sandbox). Box 1 is this test process with
// the real `sshTransport`, `BoxConnection` and `scanOnBox`. A container's own `/` is an overlay, which is not scanned; the root
// here is the volume at /var/lib/docker (Docker itself is not installed), a file system of the machine under it.
// Not verified here: the size and the time of a scan of a real computer's disk, and a box that goes to sleep during one.

const HOST = "127.0.0.1";
const PORT = Number(SECOND_SSH_PORT);
const WORK_IN_BOX = "/var/tmp/neo-box-disk-test";
const ROOT = "/var/lib/docker";
const FOLDER = `${ROOT}/neo-scan-test`;
const MIB = 2 ** 20;
/** Enough entries that the walk goes on for several of its reports (one every half second). */
const FOLDERS = 400;
const FILES_EACH = 1000;

function second(args: string[], input?: string): string {
	const r = runSecond(args, { input, timeoutMs: 600_000 });
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.out}${r.err}`);
	return r.out;
}

const walking = () =>
	runSecond(["pgrep", "-f", "disk-walk-child"]).status === 0;

describe.skipIf(skipRealHost)(
	"a scan of a file system of box 2 over ssh, by its real helper",
	() => {
		let work = "";
		let release = "";
		let hostKey = "";
		const open: { stop(): Promise<void> }[] = [];

		async function online(): Promise<{
			connection: BoxConnection;
			stop(): Promise<void>;
		}> {
			const transport = sshTransport({
				address: HOST,
				port: PORT,
				hostKey,
				privateKey: readFileSync(join(work, "agent"), "utf8"),
				tmpDir: work,
			});
			const connection = new BoxConnection({
				name: "box-2",
				release,
				transport,
				timing: {
					reconnectMs: [500, 1000],
					pingIntervalMs: 2000,
					helloTimeoutMs: 30_000,
				},
			});
			const stop = async () => {
				await connection.stop();
				await transport.dispose();
			};
			open.push({ stop });
			connection.start();
			await new Promise<void>((resolve, reject) => {
				const isOnline = (s: BoxState) => s.link === "online";
				if (isOnline(connection.state)) return resolve();
				const timer = setTimeout(() => {
					off();
					reject(
						new Error(
							`still ${connection.state.link} (${connection.state.reason ?? "no reason"})`,
						),
					);
				}, 120_000);
				const off = connection.onState((s) => {
					if (!isOnline(s)) return;
					clearTimeout(timer);
					off();
					resolve();
				});
			});
			return { connection, stop };
		}

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-box-disk-"));
			stopSecond();
			startSecond();
			// the worker role of the installer, on the release this checkout built
			mkdirSync(join(work, "rel"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(work, "rel")]);
			second(["mkdir", "-p", `${WORK_IN_BOX}/rel`]);
			execFileSync("docker", [
				"cp",
				`${work}/rel/.`,
				`${SECOND_NAME}:${WORK_IN_BOX}/rel/`,
			]);
			for (const k of ["agent", "terminal"])
				execFileSync("ssh-keygen", [
					"-q",
					"-t",
					"ed25519",
					"-N",
					"",
					"-f",
					join(work, k),
				]);
			const pub = (k: string) =>
				readFileSync(join(work, `${k}.pub`), "utf8")
					.trim()
					.split(" ")
					.slice(0, 2)
					.join(" ");
			second(
				["sh", "-c", `cat > ${WORK_IN_BOX}/keys`],
				`from ${HOST}\nagent ${pub("agent")}\nterminal ${pub("terminal")}\n`,
			);
			const install = runSecond(
				[
					"bash",
					`${WORK_IN_BOX}/rel/neo/install/install.sh`,
					"--yes",
					"--allow-tcg",
					"--skip-bridge",
					"--no-tailscale",
					"--no-docker",
					"--role",
					"worker",
					"--agent-keys",
					`${WORK_IN_BOX}/keys`,
					"--login-user",
					"user",
				],
				{ timeoutMs: 1_800_000 },
			);
			if (
				install.status !== 0 ||
				!/verify: \d+ passed, 0 failed/.test(install.out)
			)
				throw new Error(
					`the worker install failed: ${install.out}${install.err}`,
				);
			// the container sees box 1 as Docker's gateway, not as 127.0.0.1: the `from=` of the key is widened here
			second([
				"sed",
				"-i",
				's/from="[^"]*"/from="*"/',
				"/etc/neo/ssh/agent.keys",
			]);
			hostKey = second(["cat", "/etc/ssh/ssh_host_ed25519_key.pub"])
				.trim()
				.split(" ")
				.slice(0, 2)
				.join(" ");
			release = second(["cat", "/opt/neo/current/VERSION"]).trim();

			second([
				"sh",
				"-ec",
				[
					`mkdir -p ${FOLDER}/many`,
					`fallocate -l ${200 * MIB} ${FOLDER}/big.bin`,
					`for d in $(seq ${FOLDERS}); do`,
					`  mkdir ${FOLDER}/many/$d`,
					`  ( cd ${FOLDER}/many/$d; seq ${FILES_EACH} | xargs touch )`,
					"done",
				].join("\n"),
			]);
		}, 2_400_000);

		afterAll(async () => {
			await Promise.all(open.splice(0).map((o) => o.stop()));
			stopSecond();
			if (work) rmSync(work, { recursive: true, force: true });
		}, 300_000);

		it("finishes, tells how far it is, and finds the big file and every entry", async () => {
			const { connection } = await online();
			const seen: DiskScanProgress[] = [];
			const started = Date.now();
			const result = await scanOnBox(connection, ROOT, {
				name: "box-2",
				onProgress: (p) => seen.push(p),
			});
			console.log(
				`${result.files} files and ${result.dirs} folders in ${Date.now() - started} ms, ${seen.length} reports`,
			);
			expect(result.complete).toBe(true);
			expect(result.root).toBe(ROOT);
			expect(result.files).toBeGreaterThanOrEqual(FOLDERS * FILES_EACH + 1);
			expect(result.dirs).toBeGreaterThanOrEqual(FOLDERS);
			expect(seen.length).toBeGreaterThan(0);
			const folder = result.tree.children?.find(
				(n) => n.name === "neo-scan-test",
			);
			const big = folder?.children?.find((n) => n.name === "big.bin");
			expect(big?.size).toBe(200 * MIB);
			expect(big?.disk).toBeGreaterThanOrEqual(200 * MIB);
			expect(walking()).toBe(false);
		}, 300_000);

		it("stopped, it gives what it had seen, and the connection goes on", async () => {
			const { connection } = await online();
			const stop = new AbortController();
			const result = await scanOnBox(connection, ROOT, {
				name: "box-2",
				signal: stop.signal,
				onProgress: () => stop.abort(),
			});
			expect(result.complete).toBe(false);
			expect(result.files).toBeGreaterThan(0);
			expect(result.files).toBeLessThan(FOLDERS * FILES_EACH);
			expect(walking()).toBe(false);
			expect((await connection.request("box.ping", {})).t).toBeGreaterThan(0);
		}, 300_000);

		it("a connection that ends takes the walk on the box with it", async () => {
			const { connection, stop } = await online();
			let first = () => {};
			const begun = new Promise<void>((resolve) => {
				first = resolve;
			});
			const scan = scanOnBox(connection, ROOT, {
				name: "box-2",
				onProgress: () => first(),
			});
			const failed = expect(scan).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
			await begun;
			await stop();
			await failed;
			await expect
				.poll(walking, { timeout: 30_000, interval: 250 })
				.toBe(false);
		}, 300_000);

		it("the box itself refuses a root that is no file system to scan", async () => {
			const { connection } = await online();
			for (const root of ["/proc", "/run", "/etc"])
				await expect(
					scanOnBox(connection, root, { name: "box-2" }),
				).rejects.toThrow();
			expect((await connection.request("box.ping", {})).t).toBeGreaterThan(0);
		}, 180_000);
	},
);
