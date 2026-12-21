import {
	type ChildProcessWithoutNullStreams,
	execFileSync,
	spawn,
} from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeGateway,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// The file browser's service against the dev target: the installed release's own code, running as the neo user, talks
// to the two socket-activated file services of install stage 73 (no ssh): neo-files-host as the login user (user, a
// regular non-root account) for home, /etc and the rest, and neo-files-roots as the neo user for /mnt/neo, /srv/stacks
// and the VM images. Every claim about files is checked from outside, as user or root.
// The scenario script (files-scenario.mjs) answers one JSON line per call, calls run concurrently.

const remote = `/var/tmp/neo-files-test-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";
const WORK = `/home/user/neo-files-${process.pid}`;
const ROOT_DIR = `/var/tmp/neo-files-root-${process.pid}`;
const PWNED = "/var/tmp/neo-files-pwned";
const SHARE = "/mnt/neo/files-test-share";
const LATE_SHARE = "/mnt/neo/files-test-late";

interface Answer {
	id: number;
	ok: boolean;
	result?: any;
	error?: { name: string; code: string; filesCode: string; message: string };
}

const asUser = (command: string) => run(["bash", "-c", command], "user");
const mkdirSync_ = (dir: string) =>
	ok(["bash", "-c", `mkdir -p ${dir} && chown neo:neo ${dir}`]);
const userFree = (command: string) => ok(["bash", "-c", command]);
const userOk = (command: string) => {
	const r = asUser(command);
	if (r.status !== 0) throw new Error(`${command} failed: ${r.err}`);
	return r.out;
};

class Scenario {
	#child: ChildProcessWithoutNullStreams;
	#waiting = new Map<number, (answer: Answer) => void>();
	#next = 1;
	stderr = "";
	constructor() {
		this.#child = spawn(
			"docker",
			["exec", "-i", container, "runuser", "-u", "neo", "--", NODE, SCRIPT],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		this.#child.stderr.on("data", (d) => {
			this.stderr += d;
		});
		createInterface({ input: this.#child.stdout }).on("line", (line) => {
			const answer = JSON.parse(line) as Answer;
			this.#waiting.get(answer.id)?.(answer);
			this.#waiting.delete(answer.id);
		});
	}
	/** The answer to one call; a failed call comes back as `ok: false`. */
	call(call: string, ...args: unknown[]): Promise<Answer> {
		const id = this.#next++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`no answer to ${call}\n${this.stderr}`)),
				120_000,
			);
			this.#waiting.set(id, (answer) => {
				clearTimeout(timer);
				resolve(answer);
			});
			this.#child.stdin.write(`${JSON.stringify({ id, call, args })}\n`);
		});
	}
	/** The result of a call that must work. */
	async ok(call: string, ...args: unknown[]) {
		const answer = await this.call(call, ...args);
		if (!answer.ok)
			throw new Error(`${call} failed: ${JSON.stringify(answer.error)}`);
		return answer.result;
	}
	close() {
		this.#child.stdin.end();
		this.#child.kill();
	}
}

const sha256 = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");

describe.skipIf(skipRealHost)(
	"the file browser as the login user on the dev target",
	() => {
		let work = "";
		let s: Scenario;

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-files-test-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			removeNeo();
			// a gateway that an earlier file installed (the uninstaller leaves Caddy) would be verified by this run, which skips it
			removeGateway();
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", "files-scenario.mjs"),
				`${container}:${SCRIPT}`,
			]);
			// No Docker, gateway or tunnel: the file services need only the login user (stage 60) and stage 73.
			const r = install(
				`${remote}/a`,
				"--no-virtio-win",
				"--no-docker",
				"--skip-gateway",
				"--no-cloudflared",
			);
			expect(r.status, r.err).toBe(0);
			userOk(`rm -rf ${WORK} && mkdir -p ${WORK}`);
			ok([
				"bash",
				"-c",
				`rm -rf ${ROOT_DIR} ${PWNED}; mkdir -p ${ROOT_DIR} && echo "root's secret" > ${ROOT_DIR}/secret.txt && chmod 0600 ${ROOT_DIR}/secret.txt && chmod 0755 ${ROOT_DIR}`,
			]);
			s = new Scenario();
		}, 60 * 60_000);

		afterAll(() => {
			s?.close();
			run([
				"bash",
				"-c",
				`umount ${WORK}/mnt 2>/dev/null; rm -rf ${WORK} ${ROOT_DIR} ${PWNED} ${remote}`,
			]);
			rmSync(work, { recursive: true, force: true });
			removeNeo();
		});

		it("runs as the login user, not as the neo service user", async () => {
			const home = await s.ok("home");
			expect(home).toMatchObject({ home: "/home/user", user: "user" });
			expect((await s.ok("identity")).euid).not.toBe(0);
			// what the helper creates belongs to user; the neo user cannot even look into /home/user
			await s.ok("create", `${WORK}/made-by-helper.txt`, "file");
			await s.ok("create", `${WORK}/made-dir`, "dir");
			expect(
				userOk(`stat -c '%U %a' ${WORK}/made-by-helper.txt`).trim(),
			).toMatch(/^user (644|664)$/);
			expect(userOk(`stat -c %U ${WORK}/made-dir`).trim()).toBe("user");
			const neo = run(["bash", "-c", `ls ${WORK}`], "neo");
			expect(neo.status).not.toBe(0);
		});

		it("lists, reads, saves, renames and deletes with that user's rights", async () => {
			const dir = `${WORK}/cycle`;
			await s.ok("create", dir, "dir");
			await s.ok("create", `${dir}/a.txt`, "file");
			const listed = await s.ok("list", dir);
			expect(listed.entries.map((e: { name: string }) => e.name)).toEqual([
				"a.txt",
			]);
			const read = await s.ok("read", `${dir}/a.txt`);
			expect(read).toMatchObject({ kind: "text", content: "" });
			const saved = await s.ok("save", {
				path: `${dir}/a.txt`,
				content: "héllo\nworld\n",
				token: read.token,
				force: false,
			});
			expect(saved).toMatchObject({ status: "saved", atomic: true });
			expect(userOk(`cat ${dir}/a.txt`)).toBe("héllo\nworld\n");
			await s.ok("rename", `${dir}/a.txt`, `${dir}/b.txt`);
			expect(asUser(`test -e ${dir}/a.txt`).status).not.toBe(0);
			expect(userOk(`cat ${dir}/b.txt`)).toBe("héllo\nworld\n");
			await s.ok("remove", `${dir}/b.txt`, false);
			await s.ok("remove", dir, false);
			expect(asUser(`test -e ${dir}`).status).not.toBe(0);
		});

		it("a save keeps the mode and the owner, and leaves no temporary file", async () => {
			const file = `${WORK}/mode.txt`;
			userOk(`printf 'old' > ${file} && chmod 0640 ${file}`);
			const read = await s.ok("read", file);
			await s.ok("save", {
				path: file,
				content: "new",
				token: read.token,
				force: false,
			});
			expect(userOk(`stat -c '%a %U' ${file}`).trim()).toBe("640 user");
			expect(userOk(`ls -A ${WORK} | grep -c '\\.part$' || true`).trim()).toBe(
				"0",
			);
		});

		it("a file that changed since the read is a conflict, and force overwrites", async () => {
			const file = `${WORK}/conflict.txt`;
			userOk(`printf 'one' > ${file}`);
			const read = await s.ok("read", file);
			userOk(`sleep 1.1; printf 'two, from the shell' > ${file}`);
			const stale = await s.ok("save", {
				path: file,
				content: "mine",
				token: read.token,
				force: false,
			});
			expect(stale).toMatchObject({ status: "conflict", reason: "modified" });
			expect(userOk(`cat ${file}`)).toBe("two, from the shell");
			const forced = await s.ok("save", {
				path: file,
				content: "mine",
				token: read.token,
				force: true,
			});
			expect(forced.status).toBe("saved");
			expect(userOk(`cat ${file}`)).toBe("mine");
		});

		it("refuses what the login user may not do, in the user's name", async () => {
			const denied = await s.call("read", `${ROOT_DIR}/secret.txt`);
			expect(denied.error).toMatchObject({
				filesCode: "PERMISSION",
				message: "Permission denied for user",
				code: "FORBIDDEN",
			});
			const create = await s.call("create", `${ROOT_DIR}/new.txt`, "file");
			expect(create.error?.message).toBe("Permission denied for user");
			const save = await s.call("save", {
				path: `${ROOT_DIR}/secret.txt`,
				content: "x",
				token: "1:1",
				force: true,
			});
			expect(save.error?.message).toBe("Permission denied for user");
			const remove = await s.call("remove", `${ROOT_DIR}/secret.txt`, false);
			expect(remove.error?.message).toBe("Permission denied for user");
			expect(ok(["cat", `${ROOT_DIR}/secret.txt`]).trim()).toBe(
				"root's secret",
			);
			const missing = await s.call("list", `${WORK}/nope`);
			expect(missing.error).toMatchObject({
				filesCode: "NOT_FOUND",
				message: "Not found",
			});
		});

		it("shows links, follows them like the user would, and saves through them", async () => {
			const dir = `${WORK}/links`;
			userOk(
				`mkdir -p ${dir}/sub && printf 'target' > ${dir}/real.txt && ln -s real.txt ${dir}/to-file && ln -s sub ${dir}/to-dir && ln -s missing ${dir}/to-nothing && ln -s /etc/hostname ${dir}/abs`,
			);
			const { entries } = await s.ok("list", dir);
			const by = Object.fromEntries(
				entries.map((e: { name: string }) => [e.name, e]),
			);
			expect(by["to-file"].link).toEqual({ target: "real.txt", kind: "file" });
			expect(by["to-dir"].link).toEqual({ target: "sub", kind: "dir" });
			expect(by["to-nothing"].link).toEqual({
				target: "missing",
				kind: "broken",
			});
			expect(by.abs.link.kind).toBe("file");
			const read = await s.ok("read", `${dir}/to-file`);
			expect(read.content).toBe("target");
			await s.ok("save", {
				path: `${dir}/to-file`,
				content: "through the link",
				token: read.token,
				force: false,
			});
			expect(userOk(`readlink ${dir}/to-file`).trim()).toBe("real.txt");
			expect(userOk(`cat ${dir}/real.txt`)).toBe("through the link");
			// a deleted link leaves its target
			await s.ok("remove", `${dir}/to-file`, false);
			expect(userOk(`cat ${dir}/real.txt`)).toBe("through the link");
		});

		it("uploads 3 MiB byte for byte as the user, and refuses to overwrite without consent", async () => {
			const size = 3 * 1024 * 1024;
			const up = await s.ok("upload", {
				dir: WORK,
				name: "big.bin",
				bytes: size,
			});
			expect(up).toEqual({ size, name: "big.bin" });
			const onDisk = userOk(`sha256sum ${WORK}/big.bin`).split(" ")[0];
			const dl = await s.ok("download", `${WORK}/big.bin`);
			expect(dl).toMatchObject({ size, got: size, name: "big.bin" });
			expect(dl.sha256).toBe(onDisk);
			expect(userOk(`stat -c %U ${WORK}/big.bin`).trim()).toBe("user");
			const again = await s.call("upload", {
				dir: WORK,
				name: "big.bin",
				bytes: 1000,
			});
			expect(again.error).toMatchObject({
				filesCode: "EXISTS",
				message: "Already exists",
			});
			expect(userOk(`sha256sum ${WORK}/big.bin`).split(" ")[0]).toBe(onDisk);
			const over = await s.ok("upload", {
				dir: WORK,
				name: "big.bin",
				bytes: 1000,
				overwrite: true,
			});
			expect(over.size).toBe(1000);
			expect(userOk(`stat -c %s ${WORK}/big.bin`).trim()).toBe("1000");
			// a limit of 300 MiB in the scenario: refused before a byte is sent
			const huge = await s.call("upload", {
				dir: WORK,
				name: "huge.bin",
				bytes: 301 * 1024 * 1024,
			});
			expect(huge.error?.filesCode).toBe("TOO_LARGE");
		}, 180_000);

		it("an upload that is cut off leaves no temporary file behind", async () => {
			const cut = await s.call("upload", {
				dir: WORK,
				name: "cut.bin",
				bytes: 6 * 1024 * 1024,
				abortAfter: 512 * 1024,
			});
			expect(cut.ok).toBe(false);
			// the helper removes its file when ssh goes away; give sshd a moment to hang up on it
			let left = "";
			for (let i = 0; i < 40; i++) {
				left = userOk(
					`ls -A ${WORK} | grep -E '^\\.neo-upload-|^cut\\.bin$' || true`,
				).trim();
				if (left === "") break;
				await new Promise((r) => setTimeout(r, 250));
			}
			expect(left).toBe("");
			expect(userOk(`pgrep -u user -f '[h]elper-main' || true`).trim()).toBe(
				"",
			);
		}, 120_000);

		it("downloads a large file whole", async () => {
			userOk(`head -c 20000000 /dev/urandom > ${WORK}/large.bin`);
			const expected = userOk(`sha256sum ${WORK}/large.bin`).split(" ")[0];
			const dl = await s.ok("download", `${WORK}/large.bin`);
			expect(dl).toMatchObject({ size: 20_000_000, got: 20_000_000 });
			expect(dl.sha256).toBe(expected);
		}, 180_000);

		it("hostile file names run nothing and come back as written", async () => {
			const names = [
				"it's.txt",
				// a name cannot hold a slash, so these write a relative file if the shell ever ran them
				"a b$(touch neo-files-pwned).txt",
				"`touch neo-files-pwned`",
				"semi;colon&amp|pipe",
				"ünï cödé 🙂.txt",
				'"quoted".txt',
			];
			for (const name of names) {
				await s.ok("create", `${WORK}/${name}`, "file");
				const read = await s.ok("read", `${WORK}/${name}`);
				await s.ok("save", {
					path: `${WORK}/${name}`,
					content: `content of ${name}`,
					token: read.token,
					force: false,
				});
				expect((await s.ok("stat", `${WORK}/${name}`)).name).toBe(name);
			}
			const listed = (await s.ok("list", WORK)).entries.map(
				(e: { name: string }) => e.name,
			);
			for (const name of names) expect(listed).toContain(name);
			expect(run(["test", "-e", PWNED]).status).not.toBe(0);
			// the helper starts in the login user's home, the relative touch would land there or in the folder
			expect(
				userOk(
					`ls -A /home/user ${WORK} | grep -c '^neo-files-pwned$' || true`,
				).trim(),
			).toBe("0");
			for (const name of names) await s.ok("remove", `${WORK}/${name}`, false);
		});

		it("traversal-style paths are refused before the host is asked", async () => {
			for (const path of [
				"/home/user/../../etc/passwd",
				"/home//user",
				"/home/user/",
				"relative",
				`/home/user/a\nb`,
				"/home/user/./x",
			]) {
				const answer = await s.call("read", path);
				expect(answer.ok, JSON.stringify(path)).toBe(false);
				expect(answer.error?.filesCode, JSON.stringify(path)).toBe("INVALID");
			}
		});

		it("a recursive delete refuses to go into another file system", async () => {
			const dir = `${WORK}/mounted`;
			userOk(`mkdir -p ${dir}/mnt && printf 'a' > ${dir}/mine.txt`);
			ok([
				"bash",
				"-c",
				`mount -t tmpfs tmpfs ${dir}/mnt && echo keep > ${dir}/mnt/keep.txt`,
			]);
			try {
				const refused = await s.call("remove", dir, true);
				expect(refused.error?.message).toMatch(/another file system/);
				expect(ok(["cat", `${dir}/mnt/keep.txt`]).trim()).toBe("keep");
				expect(asUser(`test -e ${dir}/mine.txt`).status).toBe(0);
			} finally {
				run(["umount", `${dir}/mnt`]);
			}
			await s.ok("remove", dir, true);
			expect(asUser(`test -e ${dir}`).status).not.toBe(0);
		});

		it("the file services are two socket units, closed to everyone but root and the neo user, and no ssh login happens", async () => {
			expect(
				sh(
					"stat -c '%a %U:%G' /run/neo-files /run/neo-files/host.sock /run/neo-files/roots.sock",
				)
					.trim()
					.split("\n"),
			).toEqual(["750 root:neo", "660 root:neo", "660 root:neo"]);
			for (const unit of ["neo-files-host.socket", "neo-files-roots.socket"]) {
				expect(run(["systemctl", "is-active", unit]).out.trim()).toBe("active");
				expect(run(["systemctl", "is-enabled", unit]).out.trim()).toBe(
					"enabled",
				);
			}
			// the host service runs as the login user (from the drop-in), the roots service as neo
			expect(
				sh("systemctl show -p User --value neo-files-host@x.service").trim(),
			).toBe("user");
			expect(
				sh("systemctl show -p User --value neo-files-roots@x.service").trim(),
			).toBe("neo");
			// user (and any other account) cannot even connect
			expect(
				run(["test", "-w", "/run/neo-files/host.sock"], "user").status,
			).not.toBe(0);
			expect(run(["test", "-r", "/run/neo-files"], "user").status).not.toBe(0);
			// a batch of calls leaves no ssh login of user behind and no service instance running
			const logins = () =>
				sh(
					"journalctl -u ssh.service --no-pager 2>/dev/null | grep -c 'Accepted publickey for user' || true",
				).trim();
			const before = logins();
			await s.ok("list", WORK);
			await s.ok("stat", WORK);
			expect(logins()).toBe(before);
			await vi.waitFor(
				() =>
					expect(
						sh(
							"systemctl list-units 'neo-files-*@*.service' --no-legend --plain || true",
						).trim(),
					).toBe(""),
				{ timeout: 15_000, interval: 250 },
			);
			expect((await s.ok("identity")).euid).not.toBe(0);
		});

		describe("shares, stacks and images are served by the neo user", () => {
			const neoIds = () => sh("id -u neo; id -g neo").trim().split("\n");
			const mountShare = (where: string) => {
				const [uid, gid] = neoIds();
				ok([
					"bash",
					"-c",
					`mkdir -p ${where} && mount -t tmpfs -o uid=${uid},gid=${gid},mode=0755 tmpfs ${where}`,
				]);
			};

			// "A share mounted after neo.service started is not written by neo.service itself" holds while / is private, as it is in
			// the dev target container: with a shared / (a real host's systemd, or an earlier test file's `mount --make-rshared /`,
			// or the CI preparation) the mount propagates into neo.service's mount namespace as a writable tmpfs. The state is put
			// back afterwards for the files that come next.
			let rootWasShared = false;
			beforeAll(() => {
				rootWasShared = sh("findmnt -no PROPAGATION /").includes("shared");
				ok(["mount", "--make-rprivate", "/"]);
				ok(["bash", "-c", "mkdir -p /mnt/neo"]);
				mountShare(SHARE);
			});
			afterAll(() => {
				run([
					"bash",
					"-c",
					`umount ${SHARE} ${LATE_SHARE} 2>/dev/null; rmdir ${SHARE} ${LATE_SHARE} 2>/dev/null; true`,
				]);
				if (rootWasShared) run(["mount", "--make-rshared", "/"]);
			});

			it("the places list says which exist, and a share is written as neo", async () => {
				const home = await s.ok("home");
				const byId = Object.fromEntries(
					home.places.map((p: { id: string; available: boolean }) => [
						p.id,
						p.available,
					]),
				);
				expect(byId).toMatchObject({
					home: true,
					host: true,
					shares: true,
					// --no-docker: nothing makes /srv/stacks (the answer follows the folder)
					stacks: run(["test", "-d", "/srv/stacks"]).status === 0,
				});
				await s.ok("create", `${SHARE}/docs`, "dir");
				await s.ok("create", `${SHARE}/docs/a.txt`, "file");
				const read = await s.ok("read", `${SHARE}/docs/a.txt`);
				const saved = await s.ok("save", {
					path: `${SHARE}/docs/a.txt`,
					content: "on the share\n",
					token: read.token,
					force: false,
				});
				expect(saved.status).toBe("saved");
				// owned by neo, not by user: the roots service handled it
				expect(sh(`stat -c '%U %a' ${SHARE}/docs/a.txt`).trim()).toMatch(
					/^neo 644$/,
				);
				expect(sh(`cat ${SHARE}/docs/a.txt`)).toBe("on the share\n");
				await s.ok("rename", `${SHARE}/docs/a.txt`, `${SHARE}/docs/b.txt`);
				const listed = await s.ok("list", `${SHARE}/docs`);
				expect(listed.entries.map((e: { name: string }) => e.name)).toEqual([
					"b.txt",
				]);
				await s.ok("remove", `${SHARE}/docs`, true);
				expect(run(["test", "-e", `${SHARE}/docs`]).status).not.toBe(0);
			});

			it("uploads and downloads byte for byte, four transfers in parallel", async () => {
				const sizes = [40, 30, 20, 10].map((m) => m * 1024 * 1024);
				const targets = [
					[WORK, "p0.bin"],
					[SHARE, "p1.bin"],
					[SHARE, "p2.bin"],
					[SHARE, "p3.bin"],
				] as const;
				const started = Date.now();
				const ups = await Promise.all(
					targets.map(([dir, name], i) =>
						s.ok("upload", { dir, name, bytes: sizes[i] }),
					),
				);
				const seconds = (Date.now() - started) / 1000;
				ups.forEach((up, i) => {
					expect(up).toEqual({ size: sizes[i], name: targets[i]?.[1] });
				});
				const downs = await Promise.all(
					targets.map(([dir, name]) => s.ok("download", `${dir}/${name}`)),
				);
				downs.forEach((dl, i) => {
					const [dir, name] = targets[i] ?? ["", ""];
					expect(dl).toMatchObject({ size: sizes[i], got: sizes[i] });
					expect(dl.sha256).toBe(sh(`sha256sum ${dir}/${name}`).split(" ")[0]);
				});
				expect(sh(`stat -c %U ${SHARE}/p1.bin`).trim()).toBe("neo");
				expect(userOk(`stat -c %U ${WORK}/p0.bin`).trim()).toBe("user");
				// 100 MiB went in and out over unix sockets; this only guards against a transfer that crawls
				console.log(`files: 4 parallel uploads (100 MiB) took ${seconds} s`);
				expect(seconds).toBeLessThan(120);
				run(["bash", "-c", `rm -f ${SHARE}/p?.bin ${WORK}/p0.bin`]);
			}, 300_000);

			it("a share mounted after neo.service and the file service started is written at once", async () => {
				// The lesson of the jobs: neo.service sees a mount that was there when it started as read-only, and
				// ProtectSystem=strict keeps /mnt/neo read-only for it anyway. First show what neo.service itself can do ...
				const pid = sh("systemctl show -p MainPID --value neo.service").trim();
				expect(Number(pid)).toBeGreaterThan(0);
				const direct = run([
					"bash",
					"-c",
					`nsenter -t ${pid} -m runuser -u neo -- touch ${SHARE}/from-neo-service 2>&1`,
				]);
				expect(`${direct.out}${direct.err}`).toMatch(/Read-only file system/);
				// ... then mount a second share now, with the file service already in use above, and write to it
				mountShare(LATE_SHARE);
				await s.ok("create", `${LATE_SHARE}/hello.txt`, "file");
				const read = await s.ok("read", `${LATE_SHARE}/hello.txt`);
				await s.ok("save", {
					path: `${LATE_SHARE}/hello.txt`,
					content: "late",
					token: read.token,
					force: false,
				});
				expect(sh(`cat ${LATE_SHARE}/hello.txt`)).toBe("late");
				expect(
					run(["test", "-e", `${SHARE}/from-neo-service`]).status,
				).not.toBe(0);
				// and after a restart of neo.service, with both shares mounted before it starts
				sh("systemctl restart neo.service");
				await s.ok("create", `${SHARE}/after-restart.txt`, "file");
				expect(sh(`stat -c %U ${SHARE}/after-restart.txt`).trim()).toBe("neo");
			}, 120_000);

			it("the images folder and the stacks folder are written under the sandbox; only the stacks folder is group-writable", async () => {
				const folders = ["/var/lib/libvirt/images", "/srv/stacks"];
				const made = folders.filter((d) => run(["test", "-d", d]).status !== 0);
				// as on a real host: images owned by the service user, stacks 2775 for a group that neo is in
				ok([
					"bash",
					"-c",
					"mkdir -p /var/lib/libvirt/images /srv/stacks && chown neo:neo /var/lib/libvirt/images && chmod 0755 /var/lib/libvirt/images && chown root:neo /srv/stacks && chmod 2775 /srv/stacks",
				]);
				try {
					for (const base of folders) {
						const dir = `${base}/files-test-${process.pid}`;
						await s.ok("create", dir, "dir");
						await s.ok("create", `${dir}/a.txt`, "file");
						const read = await s.ok("read", `${dir}/a.txt`);
						const saved = await s.ok("save", {
							path: `${dir}/a.txt`,
							content: "written under the sandbox\n",
							token: read.token,
							force: false,
						});
						expect(saved.status, base).toBe("saved");
						expect(sh(`cat ${dir}/a.txt`), base).toBe(
							"written under the sandbox\n",
						);
						const up = await s.ok("upload", {
							dir,
							name: "up.bin",
							bytes: 1024 * 1024,
						});
						expect(up.size, base).toBe(1024 * 1024);
						await s.ok("rename", `${dir}/up.bin`, `${dir}/moved.bin`);
						expect(run(["test", "-s", `${dir}/moved.bin`]).status, base).toBe(
							0,
						);
						const listed = await s.ok("list", dir);
						expect(
							listed.entries.map((e: { name: string }) => e.name).sort(),
							base,
						).toEqual(["a.txt", "moved.bin"]);
						// group-writable only under the stacks folder (--group-write), 0644 and 0755 elsewhere
						const want = base === "/srv/stacks" ? "664 775" : "644 755";
						expect(
							`${sh(`stat -c %a ${dir}/a.txt`).trim()} ${sh(`stat -c %a ${dir}`).trim().replace(/^2/, "")}`,
							base,
						).toBe(want);
						expect(sh(`stat -c %U ${dir}/a.txt`).trim(), base).toBe("neo");
						await s.ok("remove", dir, true);
						expect(run(["test", "-e", dir]).status, base).not.toBe(0);
					}
					// a served folder itself and a share's mount point are not deleted
					const root = await s.call("remove", "/srv/stacks", true);
					expect(root.error?.message).toBe(
						"A served folder itself cannot be deleted",
					);
					await s.ok("create", `${SHARE}/keep.txt`, "file");
					const mount = await s.call("remove", SHARE, true);
					expect(mount.error?.message).toMatch(/mount point/);
					expect(run(["test", "-e", `${SHARE}/keep.txt`]).status).toBe(0);
				} finally {
					for (const d of made)
						run(["bash", "-c", `rmdir ${d} 2>/dev/null; true`]);
				}
			}, 120_000);

			it("an upload to a share that is cut off leaves no temporary file", async () => {
				const cut = await s.call("upload", {
					dir: SHARE,
					name: "cut.bin",
					bytes: 12 * 1024 * 1024,
					abortAfter: 1024 * 1024,
				});
				expect(cut.ok).toBe(false);
				let left = "x";
				for (let i = 0; i < 40 && left !== ""; i++) {
					left = sh(
						`ls -A ${SHARE} | grep -E '^[.]neo-upload-|^cut[.]bin$' || true`,
					).trim();
					if (left !== "") await new Promise((r) => setTimeout(r, 250));
				}
				expect(left).toBe("");
			}, 60_000);

			it("the roots service serves its folders only, and neo's own secrets are out of its sight", async () => {
				for (const path of [
					"/etc/hostname",
					"/var/lib/neo/neo.db",
					"/home/user",
				]) {
					const answer = await s.ok("raw", "roots", { op: "stat", path });
					expect(answer, path).toMatchObject({
						ok: false,
						code: "INVALID",
						message: "That place is not served here",
					});
				}
				// A link planted in a share (by a NAS client, say) cannot lead out of it: not to the database or the key, not
				// to /etc or the logs, not into the stacks. The helper refuses it, and the unit does not see those places anyway.
				// "Not found" where the unit does not even have the target (/var and /run are empty in it): the sandbox says no first
				const REFUSED =
					/^(That link leads outside the served folders|Not found)$/;
				mkdirSync_(`${SHARE}/sub`);
				ok([
					"bash",
					"-c",
					`ln -sfn /var/lib/neo/neo.db ${SHARE}/leak-db && ln -sfn /var/lib/neo/secret.key ${SHARE}/leak-key && ln -sfn /etc/hostname ${SHARE}/leak-host && ln -sfn /etc ${SHARE}/leak-etc && ln -sfn /var/log ${SHARE}/leak-log && ln -sfn /run ${SHARE}/leak-run && mkdir -p /srv/stacks/files-test && echo compose > /srv/stacks/files-test/compose.yaml && ln -sfn /srv/stacks/files-test/compose.yaml ${SHARE}/leak-stack && ln -sfn /srv/stacks/files-test ${SHARE}/leak-stack-dir`,
				]);
				try {
					for (const link of [
						"leak-db",
						"leak-key",
						"leak-host",
						"leak-stack",
					]) {
						const read = await s.call("read", `${SHARE}/${link}`);
						expect(read.error?.message, link).toMatch(REFUSED);
						const write = await s.call("save", {
							path: `${SHARE}/${link}`,
							content: "x",
							token: "0:0",
							force: true,
						});
						expect(write.ok, link).toBe(false);
						const up = await s.call("upload", {
							dir: SHARE,
							name: link,
							overwrite: true,
							base64: "eA==",
						});
						expect(up.ok, link).toBe(false);
					}
					for (const link of [
						"leak-etc",
						"leak-log",
						"leak-run",
						"leak-stack-dir",
					]) {
						for (const call of [
							["list", `${SHARE}/${link}`],
							["create", `${SHARE}/${link}/new`, "file"],
							["remove", `${SHARE}/${link}/x`, false],
						] as const) {
							const answer = await s.call(...call);
							expect(answer.error?.message, `${call[0]} ${link}`).toMatch(
								REFUSED,
							);
						}
					}
					expect(sh("cat /srv/stacks/files-test/compose.yaml").trim()).toBe(
						"compose",
					);
					expect(run(["test", "-e", "/etc/new"]).status).not.toBe(0);
					// links that stay inside the share still work
					userFree(`ln -sfn ${SHARE}/sub ${SHARE}/in-share`);
					expect((await s.ok("list", `${SHARE}/in-share`)).entries).toEqual([]);
				} finally {
					run([
						"bash",
						"-c",
						"rm -rf /srv/stacks/files-test; rmdir /srv/stacks 2>/dev/null; true",
					]);
				}
			});

			it("a file cannot be moved between the host and a share in one call", async () => {
				await s.ok("create", `${WORK}/stay.txt`, "file");
				const moved = await s.call(
					"rename",
					`${WORK}/stay.txt`,
					`${SHARE}/stay.txt`,
				);
				expect(moved.error).toMatchObject({ filesCode: "CROSS_DEVICE" });
				expect(asUser(`test -e ${WORK}/stay.txt`).status).toBe(0);
				await s.ok("remove", `${WORK}/stay.txt`, false);
			});
		});

		it("sends bytes, not shell: a file whose content has a NUL and CRLF survives a download", async () => {
			const content = Buffer.from([0x61, 0, 0x0d, 0x0a, 0xff, 0xfe, 0x62]);
			const b64 = content.toString("base64");
			await s.ok("upload", { dir: WORK, name: "raw.bin", base64: b64 });
			const dl = await s.ok("download", `${WORK}/raw.bin`);
			expect(dl.sha256).toBe(sha256(content));
			expect(await s.ok("read", `${WORK}/raw.bin`)).toEqual({
				kind: "binary",
				size: 7,
			});
		});
	},
);
