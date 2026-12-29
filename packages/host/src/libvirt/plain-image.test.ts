import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { copyOut, imageFiles } from "./plain-image.js";

let base = "";
let share = "";
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-plain-")));
	share = join(base, "share");
	mkdirSync(join(share, "isos"), { recursive: true });
	mkdirSync(join(base, "private"));
	writeFileSync(join(base, "private", "secret.img"), "secret");
	writeFileSync(join(share, "isos", "good.img"), "good");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("an image is the file itself", () => {
	test("an ordinary file is taken, and is the same one each time", async () => {
		const dir = join(share, "isos");
		const id = await imageFiles.look(dir, "good.img");
		expect(await imageFiles.look(dir, "good.img")).toBe(id);
		expect(await imageFiles.isLink(dir, "good.img")).toBe(false);
		const { handle, bytes } = await imageFiles.open(dir, "good.img");
		expect(bytes).toBe(4);
		expect((await handle.readFile()).toString()).toBe("good");
		await handle.close();
	});

	test.each([
		["to a file outside", "../../private/secret.img"],
		["to a file beside it", "good.img"],
		["to nothing", "gone.img"],
	])("a link %s is refused with a sentence", async (_, to) => {
		const dir = join(share, "isos");
		symlinkSync(to, join(dir, "x.img"));
		for (const act of [imageFiles.look, imageFiles.open])
			await expect(act(dir, "x.img")).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringMatching(/^x\.img is a link, .*put the file/),
			});
		expect(await imageFiles.isLink(dir, "x.img")).toBe(true);
	});

	test("a file below a folder that became a link is refused", async () => {
		const dir = join(share, "isos");
		renameSync(dir, join(share, "before"));
		symlinkSync(join(base, "private"), dir);
		for (const act of [imageFiles.look, imageFiles.open])
			await expect(act(dir, "secret.img")).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringContaining("a folder that is one"),
			});
	});

	test("a folder is no image, and a missing file is not found", async () => {
		mkdirSync(join(share, "isos", "dir.img"));
		await expect(
			imageFiles.look(join(share, "isos"), "dir.img"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			imageFiles.look(join(share, "isos"), "gone.img"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await imageFiles.isLink(join(share, "isos"), "dir.img")).toBe(false);
	});

	test("what is read is the file that was looked at, even when a link takes its place", async () => {
		const dir = join(share, "isos");
		const { handle } = await imageFiles.open(dir, "good.img");
		rmSync(join(dir, "good.img"));
		symlinkSync(join(base, "private", "secret.img"), join(dir, "good.img"));
		await copyOut(handle, join(base, "out"));
		await handle.close();
		expect(readFileSync(join(base, "out"), "utf8")).toBe("good");
	});

	test("a copy keeps every byte, zeros too", async () => {
		const content = Buffer.concat([
			Buffer.alloc(3 * 2 ** 20),
			Buffer.from("end"),
			Buffer.alloc(2 ** 20),
		]);
		writeFileSync(join(share, "isos", "holes.img"), content);
		const { handle } = await imageFiles.open(join(share, "isos"), "holes.img");
		await copyOut(handle, join(base, "out"));
		await handle.close();
		expect(readFileSync(join(base, "out")).equals(content)).toBe(true);
	});
});
