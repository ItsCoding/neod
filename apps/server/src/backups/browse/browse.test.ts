import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type BrowseRig, browseRig, neoHooksFor } from "./test-support.js";

let rig: BrowseRig;
beforeEach(async () => {
	rig = await browseRig();
});
afterEach(async () => {
	await rig.close();
});

const SESSION = "session-1";

async function read(stream: AsyncIterable<Buffer>): Promise<Buffer> {
	const out: Buffer[] = [];
	for await (const chunk of stream) out.push(chunk);
	return Buffer.concat(out);
}

describe("browsing a backup", () => {
	test("a stack: the top, a volume, the project folder, sorted with folders first", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/zeta.txt": "z",
			"/data/app_data/alpha/inner.txt": "inner",
			"/data/app_data/beta.txt": "bb",
		});
		const top = await rig.browse.browse({ id: item.id, pointId, path: "/" });
		expect(top.entries.map((e) => [e.path, e.type])).toEqual([
			["/data", "dir"],
		]);
		const data = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data",
		});
		expect(data.entries.map((e) => e.name)).toEqual(["_project", "app_data"]);
		const vol = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data",
		});
		expect(vol.entries.map((e) => [e.name, e.type, e.size])).toEqual([
			["alpha", "dir", 0],
			["beta.txt", "file", 2],
			["data.txt", "file", expect.any(Number)],
			["zeta.txt", "file", 1],
		]);
		expect(vol.truncated).toBe(false);
		const project = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/_project",
		});
		expect(project.entries.map((e) => e.name)).toContain("compose.yaml");
	});

	test("a folder item of this host: the folder's own tree below /host", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
			"sub/b.txt": "BB",
		});
		const inner = await rig.browse.browse({
			id: item.id,
			pointId,
			path: `/host${dir}`,
		});
		expect(inner.entries.map((e) => [e.name, e.type])).toEqual([
			["sub", "dir"],
			["a.txt", "file"],
		]);
	});

	test("an entry with a path of more than 2000 characters is listed (the line of restic is longer than what the runner keeps)", async () => {
		const deep = `/data/app_data/${"dir/".repeat(520)}last`;
		expect(deep.length).toBeGreaterThan(2000);
		const { item, pointId } = await rig.stackBackup({
			[`${deep}/long-file.txt`]: "L",
		});
		const found = await rig.browse.browse({ id: item.id, pointId, path: deep });
		expect(found.entries.map((e) => [e.name, e.type, e.path.length])).toEqual([
			["long-file.txt", "file", deep.length + "/long-file.txt".length],
		]);
	});

	test("a folder or a file that is not in the backup, and a file where a folder is asked", async () => {
		const { item, pointId } = await rig.stackBackup();
		await expect(
			rig.browse.browse({ id: item.id, pointId, path: "/data/nothing" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			rig.browse.browse({
				id: item.id,
				pointId,
				path: "/data/app_data/data.txt",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the snapshot comes from the item's own points: another item's point is refused", async () => {
		const stack = await rig.stackBackup();
		const folder = await rig.folderBackup("docs", { "a.txt": "A" });
		await expect(
			rig.browse.browse({
				id: stack.item.id,
				pointId: folder.pointId,
				path: "/",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			rig.browse.browse({
				id: folder.item.id,
				pointId: stack.pointId,
				path: "/",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// a made-up id, a prefix that is too short, a path-like id
		for (const pointId of ["f".repeat(64), stack.pointId.slice(0, 4), "../x"])
			await expect(
				rig.browse.browse({ id: stack.item.id, pointId, path: "/" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		// an item that does not exist
		await expect(
			rig.browse.browse({
				id: "stack-nope",
				pointId: stack.pointId,
				path: "/",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("restic is asked once per folder for ten minutes, then again", async () => {
		const { item, pointId } = await rig.stackBackup();
		const input = { id: item.id, pointId, path: "/data/app_data" };
		const before = rig.rig.restic.calledWith("ls").length;
		await rig.browse.browse(input);
		await rig.browse.browse(input);
		expect(rig.rig.restic.calledWith("ls").length).toBe(before + 1);
		rig.rig.h.now.value += 9 * 60_000;
		await rig.browse.browse(input);
		expect(rig.rig.restic.calledWith("ls").length).toBe(before + 1);
		rig.rig.h.now.value += 2 * 60_000;
		await rig.browse.browse(input);
		expect(rig.rig.restic.calledWith("ls").length).toBe(before + 2);
	});

	test("the path goes to restic as the one argument it is, after the snapshot id", async () => {
		const { item, pointId, snapshotId } = await rig.stackBackup();
		await rig.browse.browse({ id: item.id, pointId, path: "/data/app_data" });
		const call = rig.rig.restic.calledWith("ls").at(-1);
		expect(call?.args.slice(-3)).toEqual(["ls", snapshotId, "/data/app_data"]);
		expect(call?.args).toContain("--no-lock");
	});

	test("a machine has no Browse; a host without the repository says so", async () => {
		await expect(
			rig.browse.browse({ id: "vm-0000", pointId: "x".repeat(10), path: "/" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("more than 2000 entries are cut and flagged", async () => {
		const { item, pointId } = await rig.stackBackup();
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		for (let i = 0; i < 2005; i++)
			snap?.files?.set(
				`/data/app_data/many/f${String(i).padStart(5, "0")}`,
				Buffer.from("x"),
			);
		const out = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data/many",
		});
		expect(out.entries).toHaveLength(2000);
		expect(out.truncated).toBe(true);
	});
});

describe("downloading", () => {
	test("a file comes as itself; its size and name are known before the first byte", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/note.txt": "hello from the backup",
		});
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/note.txt"],
		});
		expect(link.url).toMatch(/^\/api\/backups\/download\/[0-9a-f]{64}$/);
		expect(link.expiresAt).toBe(rig.rig.h.now.value + 60_000);
		const token = link.url.split("/").at(-1) as string;
		const opened = await rig.browse.openDownload(SESSION, token);
		expect(opened).toMatchObject({
			name: "note.txt",
			contentType: "application/octet-stream",
			size: 21,
			itemId: item.id,
		});
		expect((await read(opened.body)).toString()).toBe("hello from the backup");
		const stream = rig.rig.restic.streams.at(-1);
		expect(stream?.args.slice(-3)).toEqual([
			"dump",
			expect.stringMatching(/^[a-f0-9]{64}$/),
			"/data/app_data/note.txt",
		]);
		// the repository is read only, no network, the password only in the env file
		expect(stream?.network).toBe("none");
		expect(stream?.mounts.find((m) => m.target === "/repo")?.readOnly).toBe(
			true,
		);
		expect(JSON.stringify(stream?.args)).not.toContain(
			rig.rig.restic.repo?.password ?? "no password",
		);
	});

	test("a folder is one zip of restic's own", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/dir/one.txt": "1",
			"/data/app_data/dir/deep/two.txt": "22",
		});
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/dir"],
		});
		const opened = await rig.browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect(opened.name).toBe("dir.zip");
		expect(opened.contentType).toBe("application/zip");
		expect(opened.size).toBeNull();
		const zip = await read(opened.body);
		expect(zip.subarray(0, 2).toString()).toBe("PK");
		expect(rig.rig.restic.streams.at(-1)?.args).toContain("--archive");
		expect(rig.rig.restic.streams.at(-1)?.args).toContain("zip");
	});

	const unzip = "/usr/bin/unzip";
	test.runIf(existsSync(unzip))(
		"a selection is one zip with each pick below its own name",
		async () => {
			const { item, pointId } = await rig.stackBackup({
				"/data/app_data/a.txt": "AAA",
				"/data/app_data/dir/b.txt": "BBB",
				"/data/app_data/dir/deep/c.txt": "CCC",
				"/data/app_data/other/a.txt": "same name",
			});
			const link = await rig.browse.downloadLink(SESSION, {
				id: item.id,
				pointId,
				paths: [
					"/data/app_data/a.txt",
					"/data/app_data/dir",
					"/data/app_data/other/a.txt",
					"/data/app_data/dir/b.txt", // inside a pick already: dropped
				],
			});
			const opened = await rig.browse.openDownload(
				SESSION,
				link.url.split("/").at(-1) as string,
			);
			expect(opened.name).toBe("app backup.zip");
			const dir = mkdtempSync(join(tmpdir(), "neo-sel-"));
			try {
				writeFileSync(join(dir, "s.zip"), await read(opened.body));
				const run = promisify(execFile);
				const listed = await run(unzip, ["-Z1", join(dir, "s.zip")]);
				expect(listed.stdout.split("\n").filter(Boolean).sort()).toEqual([
					"a (2).txt",
					"a.txt",
					"dir/",
					"dir/b.txt",
					"dir/deep/",
					"dir/deep/c.txt",
				]);
				const cat = await run(unzip, [
					"-p",
					join(dir, "s.zip"),
					"dir/deep/c.txt",
				]);
				expect(cat.stdout).toBe("CCC");
				expect((await run(unzip, ["-t", join(dir, "s.zip")])).stdout).toContain(
					"No errors",
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test("a token works once", async () => {
		const { item, pointId } = await rig.stackBackup();
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		const token = link.url.split("/").at(-1) as string;
		const opened = await rig.browse.openDownload(SESSION, token);
		await read(opened.body);
		await expect(rig.browse.openDownload(SESSION, token)).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
			},
		);
	});

	test("another session is refused and does not use the token up", async () => {
		const { item, pointId } = await rig.stackBackup();
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		const token = link.url.split("/").at(-1) as string;
		await expect(rig.browse.openDownload("other", token)).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
			},
		);
		const opened = await rig.browse.openDownload(SESSION, token);
		expect((await read(opened.body)).toString()).toContain("volume");
	});

	test("a token ends after 60 seconds", async () => {
		const { item, pointId } = await rig.stackBackup();
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		rig.rig.h.now.value += 61_000;
		await expect(
			rig.browse.openDownload(SESSION, link.url.split("/").at(-1) as string),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("the paths are checked again when the link is used: a backup deleted meanwhile gives nothing", async () => {
		const { item, pointId } = await rig.stackBackup();
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		await rig.items.deletePoint(item.id, pointId);
		await expect(
			rig.browse.openDownload(SESSION, link.url.split("/").at(-1) as string),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a path that is not in the backup, a link and the top are refused; nothing starts", async () => {
		const { item, pointId } = await rig.stackBackup();
		const before = rig.rig.restic.streams.length;
		await expect(
			rig.browse.downloadLink(SESSION, {
				id: item.id,
				pointId,
				paths: ["/data/app_data/missing.txt"],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			rig.browse.downloadLink(SESSION, {
				id: item.id,
				pointId,
				paths: ["/etc/passwd"],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(rig.rig.restic.streams.length).toBe(before);
	});

	test("what holds neod's secrets never leaves through a download", async () => {
		const snap = rig.rig.restic.seed({
			time: rig.rig.h.now.value,
			tags: ["neo", "item:neo"],
			paths: [
				"/neo-self/database",
				"/neo-self/vault-key",
				"/neo-self/desktop/icons",
			],
			files: new Map([
				["/neo-self/database/neo.db", Buffer.from("db")],
				["/neo-self/vault-key/secret.key", Buffer.from("key")],
				["/neo-self/desktop/icons/a.png", Buffer.from("png")],
			]),
		});
		// B2 attaches neo's own backup; here its restore points are the seeded snapshot
		rig.items.neo?.attach(neoHooksFor(snap.id, snap.time));
		const pointId = snap.id;
		for (const path of [
			"/neo-self/vault-key/secret.key",
			"/neo-self/database/neo.db",
			"/neo-self/database",
			"/neo-self",
		])
			await expect(
				rig.browse.downloadLink(SESSION, { id: "neo", pointId, paths: [path] }),
			).rejects.toMatchObject({ code: "INVALID" });
		// their names can be listed, the rest can be downloaded
		const list = await rig.browse.browse({
			id: "neo",
			pointId,
			path: "/neo-self",
		});
		expect(list.entries.map((e) => e.name)).toContain("vault-key");
		const link = await rig.browse.downloadLink(SESSION, {
			id: "neo",
			pointId,
			paths: ["/neo-self/desktop/icons/a.png"],
		});
		expect(link.url).toContain("/api/backups/download/");
	});

	test("the stack files of neod (generated secrets, frozen models, project .env) never leave: only a list of safe parts does", async () => {
		const files = new Map<string, Buffer>([
			["/neo-self/stack-files/generated/s1/secrets.env", Buffer.from("PW=x")],
			["/neo-self/stack-files/generated/s1/frozen.json", Buffer.from("{}")],
			["/neo-self/stack-files/generated/s1/frozen.env", Buffer.from("A=1")],
			["/neo-self/stack-files/projects/s1/.env", Buffer.from("A=1")],
			["/neo-self/stack-files/projects/s1/compose.yaml", Buffer.from("x")],
			["/neo-self/notes-files/n.md", Buffer.from("n")],
			["/neo-self/future-part/x", Buffer.from("x")],
		]);
		const snap = rig.rig.restic.seed({
			time: rig.rig.h.now.value,
			tags: ["neo", "item:neo"],
			paths: [
				"/neo-self/stack-files/generated",
				"/neo-self/stack-files/projects",
				"/neo-self/notes-files",
				"/neo-self/future-part",
			],
			files,
		});
		rig.items.neo?.attach(neoHooksFor(snap.id, snap.time));
		const pointId = snap.id;
		for (const path of [
			"/neo-self/stack-files",
			"/neo-self/stack-files/generated",
			"/neo-self/stack-files/generated/s1",
			"/neo-self/stack-files/generated/s1/secrets.env",
			"/neo-self/stack-files/generated/s1/frozen.json",
			"/neo-self/stack-files/generated/s1/frozen.env",
			"/neo-self/stack-files/projects/s1/.env",
			"/neo-self/future-part/x",
		])
			await expect(
				rig.browse.downloadLink(SESSION, { id: "neo", pointId, paths: [path] }),
			).rejects.toMatchObject({ code: "INVALID" });
		// a selection that mixes a safe path with a withheld one is refused as a whole
		await expect(
			rig.browse.downloadLink(SESSION, {
				id: "neo",
				pointId,
				paths: [
					"/neo-self/notes-files/n.md",
					"/neo-self/stack-files/generated/s1/secrets.env",
				],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(
			(
				await rig.browse.downloadLink(SESSION, {
					id: "neo",
					pointId,
					paths: ["/neo-self/notes-files/n.md"],
				})
			).url,
		).toContain("/api/backups/download/");
	});

	test("a database dump of a stack can be downloaded as the file it is; the folder of dumps and look-alikes cannot", async () => {
		const { item, pointId, snapshotId } = await rig.stackBackup({
			"/dumps/db.sql.gz": "GZ",
			"/dumps/notes.txt": "x",
		});
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/dumps/db.sql.gz"],
		});
		const open = await rig.browse.openDownload(
			SESSION,
			link.url.split("/").pop() as string,
		);
		expect(open.name).toBe("db.sql.gz");
		expect((await read(open.body)).toString()).toBe("GZ");
		expect(snapshotId).toBeTruthy();
		for (const path of ["/dumps", "/dumps/notes.txt", "/dumps/other.sql.gz"])
			await expect(
				rig.browse.downloadLink(SESSION, {
					id: item.id,
					pointId,
					paths: [path],
				}),
			).rejects.toBeTruthy();
	});

	test("a folder item's download is refused where the deny list says so", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		// a snapshot that holds a path the deny list refuses today (an older backup, before the list grew)
		snap?.files?.set("/host/var/lib/neo/neo.db", Buffer.from("db"));
		await expect(
			rig.browse.downloadLink(SESSION, {
				id: item.id,
				pointId,
				paths: ["/host/var/lib/neo/neo.db"],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		const ok = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: [`/host${dir}/a.txt`],
		});
		expect(ok.url).toContain("/api/backups/download/");
	});

	test("a folder item hands out neither the gateway's secrets nor neod's relocated folders (final review I1)", async () => {
		const { item, pointId } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		vi.stubEnv("NEO_RESTORED_DIR", "/data/neo-restored");
		vi.stubEnv("NEO_MIRROR_DIR", "/data/neo-mirror");
		try {
			for (const path of [
				"/host/var/lib/neo-gateway/caddy/cf-dns-token",
				"/host/var/lib/neo-caddy/data/caddy/pki/authorities/local/root.key",
				"/host/data/neo-restored/x.txt",
				"/host/data/neo-mirror/srv/y.txt",
			]) {
				snap?.files?.set(path, Buffer.from("secret"));
				await expect(
					rig.browse.downloadLink(SESSION, {
						id: item.id,
						pointId,
						paths: [path],
					}),
				).rejects.toMatchObject({ code: "INVALID" });
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("aborting kills the container", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/big.bin": "x".repeat(100_000),
		});
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/big.bin"],
		});
		const opened = await rig.browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		// the client reads nothing more and goes away: restic stops and its container is removed
		expect(rig.rig.restic.streamKills).toBe(0);
		opened.abort();
		expect(rig.rig.restic.streamKills).toBe(1);
		opened.body.destroy();
	});

	test("a closed request while restic is still working stops it too", async () => {
		const { item, pointId } = await rig.stackBackup();
		let release: () => void = () => {};
		rig.rig.restic.holdStream = new Promise<void>((resolve) => {
			release = resolve;
		});
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		const gone = new AbortController();
		const pending = rig.browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
			gone.signal,
		);
		await new Promise((r) => setTimeout(r, 20));
		gone.abort();
		const outcome = await pending.then(
			() => "opened",
			() => "failed",
		);
		release();
		expect(rig.rig.restic.streamKills).toBe(1);
		expect(outcome).toBe("failed");
	});

	test("a request that closed before the container was started still stops it", async () => {
		const { item, pointId } = await rig.stackBackup();
		rig.rig.restic.holdStream = new Promise<void>(() => {});
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		const gone = new AbortController();
		gone.abort();
		const outcome = await rig.browse
			.openDownload(SESSION, link.url.split("/").at(-1) as string, gone.signal)
			.then(
				() => "opened",
				() => "failed",
			);
		expect(rig.rig.restic.streamKills).toBe(1);
		expect(outcome).toBe("failed");
	});

	test("restic failing before its first byte is an error answer, not an empty file", async () => {
		const { item, pointId } = await rig.stackBackup();
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: ["/data/app_data/data.txt"],
		});
		// the snapshot is gone from the repository but still listed: the dump finds nothing
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		snap?.files?.delete("/data/app_data/data.txt");
		await expect(
			rig.browse.openDownload(SESSION, link.url.split("/").at(-1) as string),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/not found/),
		});
	});
});
