import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RemoteTransferIo } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PROJECT_CONFIG, type ServersRig, serversRig } from "./test-support.js";

// The log of a server backup (the "Show log" of a run): what a step says when it starts and ends, the dumps, the copy's progress
// and statistics, the snapshot and the retention; and the words of a copy that failed.

let t: ServersRig;
beforeEach(async () => {
	t = await serversRig();
});
afterEach(async () => {
	await t.close();
});

const logOf = (jobId: string): string[] =>
	readFileSync(join(t.rig.h.dirs.jobs, jobId, "log"), "utf8")
		.split("\n")
		.filter((l) => l !== "");

async function folders(paths = ["/data/coolify"]) {
	const made = await t.addServer({ folders: { paths, excludes: [] } });
	return made.items[0] as string;
}

/** The real pull is replaced by one that says these lines through `io` (the sizing dry run still runs for real). */
function pullSays(
	script: (io: RemoteTransferIo) => void,
	code: number | null = 0,
) {
	const real = t.remote.pull.bind(t.remote);
	t.remote.pull = async (conn, spec, io) => {
		if (spec.dryRun) return real(conn, spec, io);
		script(io);
		return { code };
	};
}

describe("the log of a server backup", () => {
	test("every step says when it starts and ends with its duration, and the snapshot and retention say what they did", async () => {
		const item = await folders();
		const jobId = await t.backup(item);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const log = logOf(jobId);
		for (const label of ["Connect", "Copy files", "Snapshot", "Retention"]) {
			expect(log).toContain(`${label}: started`);
			expect(log.some((l) => new RegExp(`^${label}: done in `).test(l))).toBe(
				true,
			);
		}
		expect(
			log.some((l) => /^snapshot [a-f0-9]+ saved, .* added$/.test(l)),
		).toBe(true);
		expect(log.some((l) => /^retention: kept \d+, removed \d+$/.test(l))).toBe(
			true,
		);
		expect(log.some((l) => /^copying 1 path: \/data\/coolify$/.test(l))).toBe(
			true,
		);
		expect(log.join("\n")).not.toMatch(/PRIVATE KEY|BEGIN OPENSSH/);
	});

	test("a failed step says so with its duration", async () => {
		const item = await folders();
		pullSays((io) => io.onLine("rsync: something odd"), 11);
		const jobId = await t.backup(item);
		const log = logOf(jobId);
		expect(log.some((l) => /^Copy files: failed after /.test(l))).toBe(true);
	});

	test("the copy's progress is one line at most every 5 seconds, and its statistics are kept", async () => {
		const item = await folders();
		const progress = (bytes: string, percent: number) =>
			`  ${bytes}  ${percent}%   10.00MB/s    0:00:12 (xfr#5, to-chk=10/100)`;
		pullSays((io) => {
			io.onLine(progress("1,000,000", 10));
			t.rig.h.now.value += 1000;
			io.onLine(progress("2,000,000", 20));
			t.rig.h.now.value += 1000;
			io.onLine(progress("3,000,000", 30));
			t.rig.h.now.value += 4000;
			io.onLine(progress("4,000,000", 40));
			io.onLine("Number of files: 3 (reg: 2, dir: 1)");
			io.onLine("Total transferred file size: 4,000,000 bytes");
		});
		const jobId = await t.backup(item);
		const log = logOf(jobId);
		const copied = log.filter((l) => l.startsWith("copied "));
		expect(copied).toEqual([
			"copied 976.6 KB (10%), 10.00MB/s",
			"copied 3.8 MB (40%), 10.00MB/s",
		]);
		expect(log).toContain("Number of files: 3 (reg: 2, dir: 1)");
		expect(log).toContain("Total transferred file size: 4,000,000 bytes");
	});

	test("a dump says its container, database, size and duration", async () => {
		const made = await t.addServer({
			projects: [
				{
					...PROJECT_CONFIG,
					dumps: [{ service: "db", engine: "postgres", enabled: true }],
				},
			] as never,
		});
		const jobId = await t.backup(made.items[0] as string);
		const log = logOf(jobId);
		expect(
			log.some((l) => /^dumping db \(postgres\) from container \S+$/.test(l)),
		).toBe(true);
		expect(log.some((l) => /^db: [\d.]+ (B|KB) in \d/.test(l))).toBe(true);
		expect(log).toContain("Database dumps: started");
	});
});

describe("a copy that rsync could not finish", () => {
	const complaint =
		'rsync: [sender] opendir "/mnt/share" failed: Permission denied (13)';
	const gone = (path: string) =>
		`rsync: [sender] link_stat "${path}" failed: No such file or directory (2)`;
	const summary =
		"rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1956) [generator=3.5.0]";

	async function backUpProject(lines: string[]) {
		const made = await t.addServer({
			projects: [{ ...PROJECT_CONFIG, dumps: [] }] as never,
		});
		const item = made.items[0] as string;
		pullSays((io) => {
			for (const line of lines) io.onLine(line);
		}, 23);
		const jobId = await t.backup(item);
		return { jobId, run: t.items.runs({ itemId: item })[0] };
	}

	// the statistics block of a run that was failed for one gone mount
	const stats = [
		"Number of files: 4,302 (reg: 3,566, dir: 736)",
		"Number of created files: 0",
		"Number of deleted files: 48 (reg: 24, dir: 24)",
		"Number of regular files transferred: 8",
		"Total file size: 893,281,012 bytes",
		"Total transferred file size: 12,342,134 bytes",
		"Literal data: 784,126 bytes",
		"Matched data: 11,558,008 bytes",
		"File list size: 55,348",
		"File list generation time: 0.005 seconds",
		"File list transfer time: 0.000 seconds",
		"Total bytes sent: 26,241",
		"Total bytes received: 933,051",
		"sent 26,241 bytes  received 933,051 bytes  127,905.60 bytes/sec",
		"total size is 893,281,012  speedup is 931.19",
	];

	test("a complaint that does not start with rsync: fails the run too", async () => {
		const { run } = await backUpProject([
			gone("/srv/media"),
			"ERROR: db/data failed verification -- update discarded.",
			summary,
		]);
		expect(run?.result).toBe("failed");
	});

	test("a bind mount that is gone from the server is left out, and the run says which", async () => {
		const { jobId, run } = await backUpProject([
			gone("/srv/media"),
			...stats,
			summary,
		]);
		expect(run?.result).toBe("succeeded");
		expect(run?.error).toContain("/srv/media");
		expect(logOf(jobId).join("\n")).toContain(
			"Not on the server any more, so not copied: /srv/media",
		);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
	});

	test("Coolify's deployment folder, the project folder of its apps, is left out when it is gone", async () => {
		// Coolify removes /artifacts/<deployment> after the deploy, the label of the project still names it
		const made = await t.addServer({
			projects: [
				{
					...PROJECT_CONFIG,
					projectDir: {
						path: "/artifacts/x2v8c4n6b1m9z3l5k7j0h4gf",
						enabled: true,
					},
					dumps: [],
				},
			] as never,
		});
		const item = made.items[0] as string;
		pullSays((io) => {
			for (const line of [
				gone("/artifacts/x2v8c4n6b1m9z3l5k7j0h4gf"),
				...stats,
				summary,
			])
				io.onLine(line);
		}, 23);
		const jobId = await t.backup(item);
		const run = t.items.runs({ itemId: item })[0];
		expect(run?.result).toBe("succeeded");
		expect(logOf(jobId).join("\n")).toContain(
			"Not on the server any more, so not copied: /artifacts/x2v8c4n6b1m9z3l5k7j0h4gf",
		);
		// the snapshot has no project folder, and the restore sheet is told so (it offers "The project folder" otherwise)
		expect((await t.items.points(item))[0]?.projectDir).toBe(false);
	});

	test("a backup whose project folder is in the snapshot says nothing about it", async () => {
		const made = await t.addServer({
			projects: [{ ...PROJECT_CONFIG, dumps: [] }] as never,
		});
		await t.backup(made.items[0] as string);
		expect(
			(await t.items.points(made.items[0] as string))[0]?.projectDir,
		).toBeUndefined();
	});

	test("a gone deployment folder and a gone bind mount are both named", async () => {
		const made = await t.addServer({
			projects: [
				{
					...PROJECT_CONFIG,
					projectDir: { path: "/artifacts/tc221", enabled: true },
					dumps: [],
				},
			] as never,
		});
		const item = made.items[0] as string;
		pullSays((io) => {
			for (const line of [
				gone("/artifacts/tc221"),
				gone("/srv/media"),
				...stats,
				summary,
			])
				io.onLine(line);
		}, 23);
		const jobId = await t.backup(item);
		expect(t.items.runs({ itemId: item })[0]?.result).toBe("succeeded");
		expect(logOf(jobId).join("\n")).toContain(
			"Not on the server any more, so not copied: /artifacts/tc221, /srv/media",
		);
	});

	test("a project folder below Coolify's deployment folder is not left out", async () => {
		const made = await t.addServer({
			projects: [
				{
					...PROJECT_CONFIG,
					projectDir: { path: "/artifacts/tc221/deeper", enabled: true },
					dumps: [],
				},
			] as never,
		});
		const item = made.items[0] as string;
		pullSays((io) => {
			for (const line of [gone("/artifacts/tc221/deeper"), summary])
				io.onLine(line);
		}, 23);
		await t.backup(item);
		expect(t.items.runs({ itemId: item })[0]?.result).toBe("failed");
	});

	test("a missing project folder still fails the run", async () => {
		const { run } = await backUpProject([gone("/opt/authentik"), summary]);
		expect(run?.result).toBe("failed");
	});

	test("a gone bind mount does not hide another complaint", async () => {
		const { run } = await backUpProject([
			gone("/srv/media"),
			complaint,
			summary,
		]);
		expect(run?.result).toBe("failed");
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
	});

	describe("files rsync could not read do not fail the whole backup", () => {
		// the lines rsync prints for a live database on a network mount, below the item's bind mount
		const SHM = "/srv/media/app/data/000000.d/account.db-shm";
		const mapping = `rsync: [sender] read errors mapping "${SHM}": Permission denied (13)`;
		const verified = `ERROR: ${SHM.slice(1)} failed verification -- update discarded.`;

		test("they are skipped and told: the run succeeds with warnings and makes its snapshot", async () => {
			const { jobId, run } = await backUpProject([
				mapping,
				mapping,
				verified,
				...stats,
				summary,
			]);
			expect(run?.result).toBe("succeeded");
			expect(run?.warnings).toBe(1);
			expect(run?.error).toContain("1 file was not copied");
			expect(run?.error).toContain(SHM);
			expect(run?.error).toContain("previous copy of them, if any, is kept");
			expect(run?.error).toContain("changed while it was being copied");
			expect(run?.error).toContain(
				"Files deleted on the server stay in the backup until a run without skipped files.",
			);
			expect(logOf(jobId)).toContain(mapping);
			expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
		});

		test("a gone deployment folder and an unreadable file make one run with warnings", async () => {
			const made = await t.addServer({
				projects: [
					{
						...PROJECT_CONFIG,
						projectDir: { path: "/artifacts/tc221", enabled: true },
						dumps: [],
					},
				] as never,
			});
			const item = made.items[0] as string;
			pullSays((io) => {
				for (const line of [
					gone("/artifacts/tc221"),
					mapping,
					...stats,
					summary,
				])
					io.onLine(line);
			}, 23);
			await t.backup(item);
			const run = t.items.runs({ itemId: item })[0];
			expect(run?.result).toBe("succeeded");
			expect(run?.warnings).toBe(1);
			expect(run?.error).toContain(
				"Not on the server any more, so not copied: /artifacts/tc221",
			);
			expect(run?.error).toContain("1 file was not copied");
		});

		test("a gone bind mount alone is no warning", async () => {
			const { run } = await backUpProject([
				gone("/srv/media"),
				...stats,
				summary,
			]);
			expect(run?.result).toBe("succeeded");
			expect(run?.warnings ?? 0).toBe(0);
		});

		test("Home says so until a run without skipped files", async () => {
			const made = await t.addServer({
				projects: [{ ...PROJECT_CONFIG, dumps: [] }] as never,
			});
			const item = made.items[0] as string;
			pullSays((io) => {
				for (const line of [mapping, ...stats, summary]) io.onLine(line);
			}, 23);
			await t.backup(item);
			const warned = t.items
				.attention()
				.filter((a) => a.id === `backup-warnings:${item}`);
			expect(warned).toHaveLength(1);
			expect(warned[0]?.level).toBe("warn");
			expect(warned[0]?.title).toContain("example-server › authentik");
			expect(warned[0]?.title).toContain("1 file was not copied");
			expect(warned[0]?.detail).toContain("previous copy");
			// the next run copies everything
			pullSays(() => {}, 0);
			await t.backup(item);
			expect(t.items.attention().map((a) => a.id)).not.toContain(
				`backup-warnings:${item}`,
			);
			expect(t.items.runs({ itemId: item })[0]?.warnings ?? 0).toBe(0);
		});

		test.each([
			["an unknown rsync line", [mapping, "rsync: something odd"]],
			[
				"a verification failure of a file that is no part of the copy",
				[mapping, "ERROR: db/data failed verification -- update discarded."],
			],
			["a verification failure and an unknown line", [verified, "rsync: odd"]],
		])(
			"%s next to the known ones still fails the run",
			async (_name, lines) => {
				const { run } = await backUpProject([...lines, ...stats, summary]);
				expect(run?.result).toBe("failed");
			},
		);

		test("a folder that cannot be opened fails the run: a whole subtree is missing", async () => {
			const { run } = await backUpProject([
				'rsync: [sender] opendir "/srv/media/data/postgres" failed: Permission denied (13)',
				...stats,
				summary,
			]);
			expect(run?.result).toBe("failed");
			expect(run?.error).toContain("/srv/media/data/postgres");
		});

		test("so does a complaint about a path the mirror holds as a folder", async () => {
			const made = await t.addServer({
				projects: [{ ...PROJECT_CONFIG, dumps: [] }] as never,
			});
			const item = made.items[0] as string;
			// the first run copies for real: the mirror now holds /srv/media as a folder tree
			await t.backup(item);
			const mirrored = join(t.mirrorRoot, item, "srv", "media");
			expect(existsSync(mirrored)).toBe(true);
			// a folder of the earlier copy (the fake server has none of its own there)
			mkdirSync(join(mirrored, "postgres"));
			const path = "/srv/media/postgres";
			pullSays((io) => {
				for (const line of [
					`rsync: [sender] link_stat "${path}" failed: Permission denied (13)`,
					...stats,
					summary,
				])
					io.onLine(line);
			}, 23);
			await t.backup(item);
			expect(t.items.runs({ itemId: item })[0]?.result).toBe("failed");
		});

		test("an unreadable root fails the run", async () => {
			const { run } = await backUpProject([
				'rsync: [sender] opendir "/srv/media" failed: Permission denied (13)',
				...stats,
				summary,
			]);
			expect(run?.result).toBe("failed");
		});

		test("more than 200 skipped paths fail the run, with the usual hint", async () => {
			const lines = Array.from(
				{ length: 201 },
				(_, i) =>
					`rsync: [sender] read errors mapping "/srv/media/f${i}": Permission denied (13)`,
			);
			const { run } = await backUpProject([...lines, ...stats, summary]);
			expect(run?.result).toBe("failed");
			expect(run?.error).toContain(
				"Some files could not be read on the server",
			);
		});

		test("another exit code fails the run, whatever the lines say", async () => {
			const made = await t.addServer({
				projects: [{ ...PROJECT_CONFIG, dumps: [] }] as never,
			});
			pullSays((io) => {
				for (const line of [mapping, ...stats, summary]) io.onLine(line);
			}, 12);
			await t.backup(made.items[0] as string);
			expect(t.items.runs({ itemId: made.items[0] as string })[0]?.result).toBe(
				"failed",
			);
		});
	});

	test("a file that cannot be read is not a refused key: the path, the reason and the hint for root", async () => {
		const item = await folders();
		pullSays((io) => io.onLine(complaint), 23);
		const jobId = await t.backup(item);
		const run = t.items.runs({ itemId: item })[0];
		expect(run?.result).toBe("failed");
		expect(run?.error).toContain("Some files could not be read on the server");
		expect(run?.error).toContain(
			'opendir "/mnt/share" failed: Permission denied (13)',
		);
		expect(run?.error).toContain("root cannot read it either");
		expect(run?.error).not.toMatch(/publickey/);
		expect(logOf(jobId)).toContain(complaint);
	});

	test("without root or sudo the hint is about sudo", async () => {
		t.remote.facts = {
			...t.remote.facts,
			rights: { ...t.remote.facts.rights, root: false, sudo: false },
		};
		const item = await folders();
		pullSays((io) => io.onLine(complaint), 23);
		await t.backup(item);
		const run = t.items.runs({ itemId: item })[0];
		expect(run?.error).toContain(
			"neod reads as the SSH user; allow sudo for rsync",
		);
	});

	test("sudo that wants a password says rights, not a broken connection (code 12)", async () => {
		const item = await folders();
		pullSays((io) => {
			io.onLine("sudo: a password is required");
			io.onLine(
				"rsync: connection unexpectedly closed (0 bytes received so far) [Receiver]",
			);
		}, 12);
		await t.backup(item);
		const run = t.items.runs({ itemId: item })[0];
		expect(run?.result).toBe("failed");
		expect(run?.error).toContain("/usr/bin/rsync");
		expect(run?.error).toContain("sudo: a password is required");
		expect(run?.error).not.toMatch(/connection to the server broke/i);
	});

	test("code 24 (files vanished) is a good backup that says so on the run and in the log", async () => {
		const item = await folders();
		pullSays(() => {}, 24);
		const jobId = await t.backup(item);
		const run = t.items.runs({ itemId: item })[0];
		expect(run?.result).toBe("succeeded");
		expect(run?.error).toContain(
			"Some files changed or disappeared while being copied",
		);
		expect(logOf(jobId)).toContain(
			"Some files changed or disappeared while being copied",
		);
	});

	test("another exit code says its number", async () => {
		const item = await folders();
		pullSays(() => {}, 11);
		await t.backup(item);
		expect(t.items.runs({ itemId: item })[0]?.error).toBe(
			"rsync failed (code 11)",
		);
	});
});
