import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type FilesRig, piecesOf, startFiles } from "./test-support.js";

// What somebody who can write to the NAS share could plant, and what the file process does about it. (Under systemd it also
// cannot see anything but the two folders; these tests are about the checks of the process itself.)

let rig: FilesRig;
let victim: string;
beforeEach(async () => {
	rig = await startFiles();
	// Somebody else's folder: what neo must never touch.
	victim = join(rig.dir, "victim");
	mkdirSync(join(victim, "RECORDED"), { recursive: true });
	writeFileSync(join(victim, "RECORDED", "state.db"), "neod's state");
	writeFileSync(join(victim, "secret.txt"), "secret");
});
afterEach(() => rig.close());

const victimIntact = () => {
	expect(readFileSync(join(victim, "RECORDED", "state.db"), "utf8")).toBe(
		"neod's state",
	);
	expect(readFileSync(join(victim, "secret.txt"), "utf8")).toBe("secret");
	expect(readdirSync(victim).sort()).toEqual(["RECORDED", "secret.txt"]);
};

describe("a link planted as the root's items folder", () => {
	beforeEach(() => {
		symlinkSync(victim, join(rig.root, "items"));
	});

	test("rmTree of items/<id> fails with a symlink refusal and removes nothing", async () => {
		await expect(
			rig.client.rmTree("root", "items/RECORDED"),
		).rejects.toMatchObject({
			reason: "forbidden",
			message: "A symlink is in the way",
		});
		victimIntact();
	});

	test("nothing under items can be listed, walked, read, written or made", async () => {
		const c = rig.client;
		const calls = [
			c.list("root", "items"),
			c.walk("root", "items"),
			c.read("root", "items/secret.txt"),
			c.write("root", "items/new", Buffer.from("x")),
			c.mkdir("root", "items/new"),
			c.mkdir("root", "items/a/b", { parents: true }),
			c.copyTree("nothing", "items/copy"),
			c.stat("root", "items/secret.txt"),
		];
		for (const result of await Promise.allSettled(calls)) {
			expect(result.status).toBe("rejected");
		}
		victimIntact();
	});

	test("stat of items says it is a link, so the sweep refuses to walk it", async () => {
		expect(await rig.client.stat("root", "items")).toMatchObject({
			type: "symlink",
		});
	});

	test("removing items itself removes the link only", async () => {
		expect(await rig.client.rmTree("root", "items")).toBe(true);
		expect(existsSync(join(rig.root, "items"))).toBe(false);
		victimIntact();
	});
});

describe("a link planted deeper", () => {
	test("a link in the middle of a path stops every call that goes through it", async () => {
		mkdirSync(join(rig.root, "items"));
		symlinkSync(victim, join(rig.root, "items", "id1"));
		await expect(
			rig.client.rmTree("root", "items/id1/RECORDED"),
		).rejects.toMatchObject({
			reason: "forbidden",
		});
		await expect(
			rig.client.trim("root", "items/id1", [{ path: "secret.txt", size: 0 }]),
		).rejects.toMatchObject({ reason: "forbidden" });
		victimIntact();
	});

	test("a link where an item folder is: rmTree removes the link and not the folder it points at", async () => {
		mkdirSync(join(rig.root, "items"));
		symlinkSync(victim, join(rig.root, "items", "id1"));
		expect(await rig.client.rmTree("root", "items/id1")).toBe(true);
		victimIntact();
	});

	test("a link planted inside a staged upload is not written through, trimmed through or read", async () => {
		mkdirSync(join(rig.staging, "u/files"), { recursive: true });
		symlinkSync(victim, join(rig.staging, "u/files/dir"));
		symlinkSync(join(victim, "secret.txt"), join(rig.staging, "u/files/f"));
		const slots = [
			{ path: "dir/new.txt", size: 3, start: 0 },
			{ path: "f", size: 3, start: 3 },
		];
		await expect(
			rig.client.writeSlots(
				"staging",
				"u/files",
				0,
				slots,
				piecesOf(Buffer.from("abc")),
			),
		).rejects.toMatchObject({ reason: "forbidden" });
		await expect(
			rig.client.writeSlots(
				"staging",
				"u/files",
				3,
				slots.slice(1),
				piecesOf(Buffer.from("xyz")),
			),
		).rejects.toMatchObject({ reason: "forbidden" });
		await expect(
			rig.client.trim("staging", "u/files", [{ path: "f", size: 0 }]),
		).rejects.toMatchObject({ reason: "forbidden" });
		await expect(rig.client.read("staging", "u/files/f")).rejects.toMatchObject(
			{ reason: "forbidden" },
		);
		expect(
			await rig.client.verify("staging", "u/files", [{ path: "f", size: 6 }]),
		).toEqual({ ok: false, path: "f" });
		victimIntact();
	});

	test("a staged upload that is itself a link is not copied", async () => {
		symlinkSync(victim, join(rig.staging, "u"));
		await expect(rig.client.copyTree("u", "out")).rejects.toMatchObject({
			reason: "forbidden",
		});
		expect(existsSync(join(rig.root, "out"))).toBe(false);
	});

	test("a link in the staged tree is left out of the copy and a link below the target's folder is refused", async () => {
		mkdirSync(join(rig.staging, "u"));
		symlinkSync(victim, join(rig.staging, "u/escape"));
		writeFileSync(join(rig.staging, "u/ok"), "ok");
		mkdirSync(join(rig.root, "items"));
		symlinkSync(victim, join(rig.root, "items/id9"));
		await expect(rig.client.copyTree("u", "items/id9")).rejects.toMatchObject({
			reason: "incomplete",
		});
		const reply = await rig.client.copyTree("u", "items/id10");
		expect(reply.skipped).toBe(1);
		expect(readdirSync(join(rig.root, "items/id10"))).toEqual(["ok"]);
		victimIntact();
	});
});

describe("a FIFO planted where a file is read or written", () => {
	test("is refused at once, the process does not wait for the other end", async () => {
		execFileSync("mkfifo", [join(rig.root, "pipe")]);
		await expect(rig.client.read("root", "pipe")).rejects.toMatchObject({
			reason: "forbidden",
		});
		mkdirSync(join(rig.staging, "u/files"), { recursive: true });
		execFileSync("mkfifo", [join(rig.staging, "u/files/p")]);
		await expect(
			rig.client.writeSlots(
				"staging",
				"u/files",
				0,
				[{ path: "p", size: 2, start: 0 }],
				piecesOf(Buffer.from("hi")),
			),
		).rejects.toBeDefined();
		await expect(
			rig.client.trim("staging", "u/files", [{ path: "p", size: 1 }]),
		).rejects.toBeDefined();
		await expect(
			rig.client.write("root", "pipe", Buffer.from("x"), { offset: 0 }),
		).rejects.toBeDefined();
		// and the process still answers
		expect((await rig.client.health()).ok).toBe(true);
	});
});

describe("hostile requests", () => {
	test("a path that tries to leave the tree never reaches the file system", async () => {
		for (const path of [
			"../victim/secret.txt",
			"a/../../victim",
			"/etc/passwd",
		]) {
			await expect(rig.client.read("root", path)).rejects.toMatchObject({
				reason: "forbidden",
				message: "Bad path",
			});
			await expect(rig.client.rmTree("root", path)).rejects.toMatchObject({
				reason: "forbidden",
				message: "Bad path",
			});
		}
		victimIntact();
	});

	test("a copy cannot take its source from the root or put its target in staging", async () => {
		writeFileSync(join(rig.root, "in-root"), "r");
		await expect(rig.client.copyTree("in-root", "x")).rejects.toMatchObject({
			reason: "not-found",
		});
		expect(existsSync(join(rig.staging, "x"))).toBe(false);
	});

	test("a request that is cut off in the middle of a chunk leaves the process serving", async () => {
		mkdirSync(join(rig.staging, "u"));
		const cut = (async function* () {
			yield Buffer.from("abc");
			throw new Error("client went away");
		})();
		await expect(
			rig.client.writeSlots(
				"staging",
				"u",
				0,
				[{ path: "f", size: 10, start: 0 }],
				cut,
			),
		).rejects.toThrow("client went away");
		expect((await rig.client.health()).ok).toBe(true);
		// what it left is cut back the way the upload code does
		await rig.client.trim("staging", "u", [{ path: "f", size: 0 }]);
		expect(existsSync(join(rig.staging, "u/f"))).toBe(false);
	});
});
