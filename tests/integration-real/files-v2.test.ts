import {
	type ChildProcessWithoutNullStreams,
	execFileSync,
	spawn,
} from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

// Files v2 against the dev target: folder zips (one folder, several chosen items), copy, the limits and confinement of both,
// and what a folder upload does (the browser makes each folder and sends each file; the helpers see single calls). The installed
// release's own code runs as the neo user and talks to the two socket-activated file services, as in files.test.ts; the
// scenario script (files-scenario.mjs) is shared with that test. Every claim about files is checked from outside, as user or root.
//
// NOT covered here (see docs/superpowers/specs/files-v2-as-built.md, "Check on the NUC"): the browser's drag and drop, and the
// volume browser (it needs the backup tool's image in the target's Docker: bash install/dev-target/seed-images.sh).

const remote = `/var/tmp/neo-files-v2-test-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";
const WORK = `/home/user/neo-files-v2-${process.pid}`;
const OUT = `/var/tmp/neo-files-v2-out-${process.pid}`;
/** A file that a name like $(touch neo-files-v2-pwned) would make if anything ran it: looked for everywhere. */
const pwned = () =>
	sh(
		"find / -xdev -name neo-files-v2-pwned -print -quit 2>/dev/null || true",
	).trim();
const SHARE = "/mnt/neo/files-v2-share";

interface Answer {
	id: number;
	ok: boolean;
	// biome-ignore lint/suspicious/noExplicitAny: answers of the scenario script are JSON of every shape
	result?: any;
	error?: { name: string; code: string; filesCode: string; message: string };
}

const asUser = (command: string) => run(["bash", "-c", command], "user");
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
	call(call: string, ...args: unknown[]): Promise<Answer> {
		const id = this.#next++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`no answer to ${call}\n${this.stderr}`)),
				170_000,
			);
			this.#waiting.set(id, (answer) => {
				clearTimeout(timer);
				resolve(answer);
			});
			this.#child.stdin.write(`${JSON.stringify({ id, call, args })}\n`);
		});
	}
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

/** A sorted list of "<sha256>  <path>" for the regular files below `dir`, and of its folders with their modes (read as root). */
const fingerprint = (dir: string) =>
	sh(
		`cd ${dir} && find . -type f -exec sha256sum {} + | sort -k2 && find . -type d -printf 'D %m %p\\n' | sort`,
	);
/** Checks a zip entry by entry (sizes, crcs, headers: what unzip -t does) and unpacks it into `into`, made by the neo user. */
const extract = (s: Scenario, zip: string, into: string) =>
	s.ok("unzipTo", { zip, into });
/** The names in a zip. */
const zipNames = async (s: Scenario, zip: string): Promise<string[]> =>
	(await s.ok("unzipTo", { zip })).map((e: { name: string }) => e.name);

describe.skipIf(skipRealHost)(
	"files v2 (folder zips, copy, limits, confinement) on the dev target",
	() => {
		let work = "";
		let s: Scenario;

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-files-v2-test-"));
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
				`rm -rf ${OUT}; mkdir -p ${OUT} && chown neo:neo ${OUT}`,
			]);
			s = new Scenario();
		}, 60 * 60_000);

		afterAll(() => {
			s?.close();
			run([
				"bash",
				"-c",
				`umount ${WORK}/tree/mnt ${SHARE} 2>/dev/null; rm -rf ${WORK} ${OUT} ${remote}; rmdir ${SHARE} 2>/dev/null; true`,
			]);
			rmSync(work, { recursive: true, force: true });
			removeNeo();
		});

		describe("a folder as one zip", () => {
			const SRC = `${WORK}/tree`;

			beforeAll(() => {
				userOk(
					[
						`mkdir -p ${SRC}/docs/deep/deeper ${SRC}/empty ${SRC}/photos`,
						`head -c 5000000 /dev/urandom > ${SRC}/photos/big.bin`,
						`head -c 1 /dev/urandom > ${SRC}/one.bin`,
						`: > ${SRC}/zero.txt`,
						`printf 'héllo wörld\\n' > "${SRC}/docs/with space ünï.txt"`,
						`head -c 70000 /dev/urandom > ${SRC}/docs/deep/deeper/d.bin`,
						`printf 'secret' > ${SRC}/docs/private.txt && chmod 0600 ${SRC}/docs/private.txt`,
						`printf '#!/bin/sh\\n' > ${SRC}/run.sh && chmod 0755 ${SRC}/run.sh`,
					].join(" && "),
				);
			});

			it("is a zip whose files equal the originals byte for byte, with the empty folder and the modes", async () => {
				const plan = await s.ok("archivePlan", { dir: WORK, names: ["tree"] });
				expect(plan).toMatchObject({
					name: "tree.zip",
					skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
				});
				const out = `${OUT}/tree.zip`;
				const got = await s.ok("archiveTo", {
					dir: WORK,
					names: ["tree"],
					out,
				});
				// the length announced is the length delivered, and equal to the plan
				expect(got.got).toBe(got.size);
				expect(got.size).toBe(plan.size);
				expect(Number(sh(`stat -c %s ${out}`).trim())).toBe(got.size);
				await extract(s, out, `${OUT}/extracted`);
				expect(fingerprint(`${OUT}/extracted/tree`)).toBe(fingerprint(SRC));
				expect(
					sh(`stat -c %a ${OUT}/extracted/tree/docs/private.txt`).trim(),
				).toBe("600");
				expect(sh(`stat -c %a ${OUT}/extracted/tree/run.sh`).trim()).toBe(
					"755",
				);
				expect(await zipNames(s, out)).toContain("tree/empty/");
			});

			it("several chosen items of one folder are one zip named after the folder", async () => {
				const out = `${OUT}/two.zip`;
				const got = await s.ok("archiveTo", {
					dir: SRC,
					names: ["docs", "one.bin", "zero.txt"],
					out,
				});
				expect(got.name).toBe("tree.zip");
				const names = await zipNames(s, out);
				expect(names).toContain("one.bin");
				expect(names).toContain("zero.txt");
				expect(names).toContain("docs/deep/deeper/d.bin");
				expect(names.some((n) => n.startsWith("photos"))).toBe(false);
				await extract(s, out, `${OUT}/extracted2`);
				expect(sh(`cd ${OUT}/extracted2 && sha256sum one.bin`)).toBe(
					userOk(`cd ${SRC} && sha256sum one.bin`),
				);
			});

			it("refuses names that are not plain names of the folder, a missing name, and too long a list", async () => {
				for (const names of [
					["../tree"],
					["docs/deep"],
					["."],
					[".."],
					[""],
					["a\nb"],
					["nope"],
				]) {
					const r = await s.call("archivePlan", { dir: SRC, names });
					expect(r.ok, JSON.stringify(names)).toBe(false);
				}
				const many = Array.from({ length: 501 }, (_, i) => `n${i}`);
				expect(
					(await s.call("archivePlan", { dir: SRC, names: many })).ok,
				).toBe(false);
			});
		});

		describe("hostile names", () => {
			const SRC = `${WORK}/hostile`;
			// names a file system allows and a shell or an XML parser would trip on
			const NAMES = [
				"-rf",
				"--help",
				"$(touch neo-files-v2-pwned)",
				"`touch neo-files-v2-pwned`",
				"a;touch neo-files-v2-pwned",
				"it's",
				'say "hi"',
				"back\\slash",
				"<script>&amp;.txt",
				"  leading and trailing  ",
				".hidden",
				"日本語の名前.txt",
				"n".repeat(255),
				"a\nb",
				"tab\there",
				"esc\u001b[31mred",
			];

			beforeAll(() => {
				ok(["mkdir", "-p", SRC]);
				ok(["chown", "user:user", SRC]);
				for (const [i, name] of NAMES.entries()) {
					// created by a script with the name in a variable, so that nothing here is interpreted either
					const r = run(
						[
							"bash",
							"-c",
							`printf 'content %s' "$2" > "$1/$3"`,
							"x",
							SRC,
							String(i),
							name,
						],
						"user",
					);
					if (r.status !== 0) throw new Error(`could not make ${i}: ${r.err}`);
				}
			});

			it("a zip with such names unpacks to files with the same content, and nothing was executed", async () => {
				const out = `${OUT}/hostile.zip`;
				await s.ok("archiveTo", { dir: WORK, names: ["hostile"], out });
				expect(pwned()).toBe("");
				await extract(s, out, `${OUT}/hostile-out`);
				const count = userOk(`ls -A ${OUT}/hostile-out/hostile | wc -l`).trim();
				expect(Number(count)).toBe(NAMES.length);
				// the dash names survived as names, not as options
				expect(sh(`cat -- "${OUT}/hostile-out/hostile/-rf"`)).toBe("content 0");
				// a name with a line break or an escape is written to the zip without them (they become "_")
				const names = await zipNames(s, out);
				expect(
					names.some(
						(n) => n.includes("\n") || n.includes(String.fromCharCode(27)),
					),
				).toBe(false);
				expect(names).toContain("hostile/a_b");
				expect(pwned()).toBe("");
			});

			it("the single-file calls of a folder upload refuse a name the host cannot take, and take the rest byte for byte", async () => {
				const dir = `${WORK}/up`;
				await s.ok("create", dir, "dir");
				for (const name of ["a\nb", "..", ".", "a/b", "", "x\u0000y"]) {
					const r = await s.call("upload", { dir, name, base64: "eA==" });
					expect(r.ok, JSON.stringify(name)).toBe(false);
				}
				for (const name of ["-rf", "$(id)", "it's", "日本語.txt"]) {
					const up = await s.ok("upload", { dir, name, bytes: 100_000 });
					expect(up.size).toBe(100_000);
				}
				expect(userOk(`ls -A ${dir} | wc -l`).trim()).toBe("4");
				expect(pwned()).toBe("");
			});
		});

		describe("links, special files and mount points are never followed", () => {
			const SRC = `${WORK}/links`;
			beforeAll(() => {
				userOk(
					[
						`mkdir -p ${SRC}/real ${SRC}/mnt`,
						`printf 'inside' > ${SRC}/real/in.txt`,
						`ln -s . ${SRC}/loop`,
						`ln -s .. ${SRC}/up`,
						`ln -s /etc ${SRC}/etc-link`,
						`ln -s /etc/passwd ${SRC}/passwd-link`,
						`ln -s real/in.txt ${SRC}/file-link`,
						`ln -s nowhere ${SRC}/dangling`,
						`mkfifo ${SRC}/fifo`,
					].join(" && "),
				);
				ok([
					"bash",
					"-c",
					`mount -t tmpfs tmpfs ${SRC}/mnt && echo 'on another mount' > ${SRC}/mnt/other.txt && chown user ${SRC}/mnt/other.txt`,
				]);
			});

			it("a zip leaves them out, says how many, and finishes at once", async () => {
				const plan = await s.ok("archivePlan", { dir: WORK, names: ["links"] });
				expect(plan.skipped).toMatchObject({ links: 6, special: 1, mounts: 1 });
				const out = `${OUT}/links.zip`;
				await s.ok("archiveTo", { dir: WORK, names: ["links"], out });
				const names = await zipNames(s, out);
				expect(names).toContain("links/real/in.txt");
				expect(
					names.some((n) => /passwd|etc-link|loop|up\/|fifo|other/.test(n)),
				).toBe(false);
				await extract(s, out, `${OUT}/links-out`);
				expect(sh(`find ${OUT}/links-out -type l | wc -l`).trim()).toBe("0");
			});

			it("a chosen name that is itself a link is refused, not followed", async () => {
				const r = await s.call("archivePlan", {
					dir: SRC,
					names: ["etc-link"],
				});
				expect(r.ok).toBe(false);
				const c = await s.call("copy", `${SRC}/etc-link`, `${WORK}/etc-copy`);
				expect(c.ok).toBe(false);
				expect(run(["test", "-e", `${WORK}/etc-copy`]).status).not.toBe(0);
			});

			it("a file the user cannot read is counted, not fatal", async () => {
				ok([
					"bash",
					"-c",
					`mkdir -p ${WORK}/mixed && echo ok > ${WORK}/mixed/a.txt && echo no > ${WORK}/mixed/b.txt && chown user ${WORK}/mixed/a.txt && chmod 0600 ${WORK}/mixed/b.txt && chown root ${WORK}/mixed/b.txt && chown user ${WORK}/mixed`,
				]);
				const plan = await s.ok("archivePlan", { dir: WORK, names: ["mixed"] });
				expect(plan.skipped.unreadable).toBeGreaterThanOrEqual(1);
				const out = `${OUT}/mixed.zip`;
				await s.ok("archiveTo", { dir: WORK, names: ["mixed"], out });
				expect(await zipNames(s, out)).toEqual(
					expect.arrayContaining(["mixed/", "mixed/a.txt"]),
				);
				expect(await zipNames(s, out)).not.toContain("mixed/b.txt");
			});
		});

		describe("a cut-off leaves nothing", () => {
			const SRC = `${WORK}/cut`;
			beforeAll(() => {
				userOk(
					`mkdir -p ${SRC} && for i in 1 2 3 4; do head -c 8000000 /dev/urandom > ${SRC}/f$i.bin; done`,
				);
			});

			it("a download that stops half way ends the helper and leaves no file; the next one works", async () => {
				const out = `${OUT}/cut.zip`;
				const cut = await s.ok("archiveTo", {
					dir: WORK,
					names: ["cut"],
					out,
					abortAfter: 200_000,
				});
				expect(cut.got).toBeLessThan(cut.size);
				await vi_waitFor(() =>
					expect(
						sh(
							"pgrep -f 'neo-files.*(host|roots)' -u user,neo -a | grep -c ' archive' || true",
						).trim(),
					).toBe("0"),
				);
				expect(
					sh(`ls -A ${WORK}/cut | grep -c '^\\.neo-' || true`).trim(),
				).toBe("0");
				// four transfer slots: the cut-off gave its slot back
				for (let i = 0; i < 6; i++)
					await s.ok("archiveTo", {
						dir: WORK,
						names: ["tree"],
						out: `${OUT}/again${i}.zip`,
					});
			});

			it("an upload that is cut off leaves neither the file nor a temporary one; what a folder upload made can be taken away without recursion", async () => {
				const dir = `${WORK}/folderup`;
				await s.ok("create", dir, "dir");
				await s.ok("create", `${dir}/sub`, "dir");
				const cutUp = await s.call("upload", {
					dir: `${dir}/sub`,
					name: "half.bin",
					bytes: 20_000_000,
					abortAfter: 300_000,
				});
				expect(cutUp.ok).toBe(false);
				expect(
					userOk(
						`ls -A ${dir}/sub | grep -E '^\\.neo-upload-|^half\\.bin$' || true`,
					).trim(),
				).toBe("");
				await s.ok("upload", {
					dir: `${dir}/sub`,
					name: "kept.bin",
					bytes: 1000,
				});
				// the rollback removes files and folders one by one, never recursively: a folder with something in it stays
				const refused = await s.call("remove", `${dir}/sub`, false);
				expect(refused.ok).toBe(false);
				await s.ok("remove", `${dir}/sub/kept.bin`, false);
				await s.ok("remove", `${dir}/sub`, false);
				await s.ok("remove", dir, false);
			});
		});

		describe("copy", () => {
			it("copies a folder with its content, modes and empty folders, and refuses to overwrite", async () => {
				const res = await s.ok("copy", `${WORK}/tree`, `${WORK}/tree-copy`);
				expect(res.entries).toBeGreaterThan(5);
				expect(fingerprint(`${WORK}/tree-copy`)).toBe(
					fingerprint(`${WORK}/tree`),
				);
				const again = await s.call("copy", `${WORK}/tree`, `${WORK}/tree-copy`);
				expect(again.ok).toBe(false);
				expect(again.error?.filesCode).toBe("EXISTS");
			});

			it("refuses a copy into itself, and a copy between the two accounts", async () => {
				const into = await s.call(
					"copy",
					`${WORK}/tree`,
					`${WORK}/tree/docs/inside`,
				);
				expect(into.ok).toBe(false);
				expect(run(["test", "-e", `${WORK}/tree/docs/inside`]).status).not.toBe(
					0,
				);
				ok([
					"bash",
					"-c",
					`mkdir -p /mnt/neo && mkdir -p ${SHARE} && mount -t tmpfs -o uid=$(id -u neo),gid=$(id -g neo),mode=0755 tmpfs ${SHARE}`,
				]);
				const cross = await s.call("copy", `${WORK}/tree`, `${SHARE}/tree`);
				expect(cross.ok).toBe(false);
				expect(cross.error?.filesCode).toBe("CROSS_DEVICE");
			});

			it("a copy on a share is made by neo, link-free, and equal to the original", async () => {
				ok([
					"bash",
					"-c",
					`mkdir -p ${SHARE}/src/sub && head -c 300000 /dev/urandom > ${SHARE}/src/sub/a.bin && echo t > ${SHARE}/src/b.txt && ln -s /etc/passwd ${SHARE}/src/pw && chown -R neo:neo ${SHARE}/src`,
				]);
				const res = await s.ok("copy", `${SHARE}/src`, `${SHARE}/dst`);
				expect(res.skipped.links).toBe(1);
				expect(sh(`stat -c %U ${SHARE}/dst/sub/a.bin`).trim()).toBe("neo");
				expect(
					sh(
						`cmp ${SHARE}/src/sub/a.bin ${SHARE}/dst/sub/a.bin; echo $?`,
					).trim(),
				).toBe("0");
				expect(run(["test", "-e", `${SHARE}/dst/pw`]).status).not.toBe(0);
				// a zip of the share: the link is not followed
				const out = `${OUT}/share.zip`;
				await s.ok("archiveTo", { dir: SHARE, names: ["src"], out });
				const names = await zipNames(s, out);
				expect(names).toContain("src/sub/a.bin");
				expect(names.some((n) => /passwd|\bpw\b/.test(n))).toBe(false);
			});
		});

		describe("the limits", () => {
			it("a folder with more entries than one zip may hold is refused with a sentence, before anything is sent", async () => {
				userOk(
					`mkdir -p ${WORK}/many && cd ${WORK}/many && seq 1 50001 | xargs touch`,
				);
				const r = await s.call("archivePlan", { dir: WORK, names: ["many"] });
				expect(r.ok).toBe(false);
				expect(r.error?.message ?? "").toMatch(/more than|too many|entries/i);
				userOk(`rm -rf ${WORK}/many`);
			});
		});
	},
);

/** Retries an assertion for a few seconds (a helper process takes a moment to end). */
async function vi_waitFor(check: () => void, timeoutMs = 15_000) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		try {
			check();
			return;
		} catch (error) {
			if (Date.now() > end) throw error;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}
}
