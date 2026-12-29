import { createHash } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadySystemView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type AppRig, appRig } from "../../test/image-rig.js";
import { qcow2 } from "../../test/made-images.js";
import { audit } from "../db/schema.js";
import { ChecksumError } from "../iso/download.js";
import { createIsoDownloadJob } from "../jobs/kinds/iso-download.js";
import type { JobImpl } from "../jobs/service.js";

const MODIFIED = Date.UTC(2026, 11, 20, 5);
let rig: AppRig;
let image: Buffer;
let asked: string[];

beforeEach(async () => {
	image = qcow2({ sizeBytes: 3 * 2 ** 30 });
	asked = [];
	rig = await appRig({
		jobs: () => [
			createIsoDownloadJob({
				fetch: async (url, file, opts) => {
					asked.push(url.href);
					const sum = createHash("sha512").update(image).digest("hex");
					const content = url.pathname.endsWith("SUMS")
						? Buffer.from(
								`${sum}  debian-13-generic-amd64.qcow2\n${sum}  debian-13-generic-arm64.qcow2\n`,
							)
						: image;
					if (opts.expected && opts.expected.hex !== sum)
						throw new ChecksumError("Checksum mismatch");
					writeFileSync(file, content);
					return {
						bytes: content.length,
						sha256: createHash("sha256").update(content).digest("hex"),
						lastModified: MODIFIED,
					};
				},
			}) as unknown as JobImpl<never>,
		],
	});
});
afterEach(() => rig.close());

const get = (input: unknown) =>
	rig.call<{ jobId: string; name: string }>("iso.ready.get", input);
const list = () => rig.query<ReadySystemView[]>("iso.ready.list");

describe("ready systems", () => {
	test("the list says who signs, and asks no maker's server", async () => {
		const systems = await list();
		expect(systems.map((s) => s.id)).toEqual([
			"debian-13",
			"debian-12",
			"ubuntu-26.04",
			"ubuntu-24.04",
			"almalinux-9",
			"rocky-9",
		]);
		expect(systems.filter((s) => !s.signed).map((s) => s.id)).toEqual([
			"debian-13",
			"debian-12",
		]);
		expect(systems[0]?.check).toContain("the maker signs none");
		expect(asked).toEqual([]);
	});

	test("one that was fetched is in the library with its day and origin, and in the list", async () => {
		const { jobId, name } = await get({ id: "debian-13" });
		const view = await rig.ended(jobId);
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		expect(view.steps.map((s) => `${s.label}: ${s.state}`)).toEqual([
			"Check the maker's list: done",
			"Download the file: done",
			"Add it to the library: done",
		]);
		expect(name).toMatch(/^debian-13-generic-(amd64|arm64)-20270115\.qcow2$/);
		expect(await rig.image(name)).toMatchObject({
			checked: true,
			format: "qcow2",
			virtualBytes: 3 * 2 ** 30,
			origin: { kind: "ready", ref: "debian-13", makerDate: "2026-12-20" },
		});
		expect((await list())[0]).toMatchObject({
			have: [{ name, makerDate: "2026-12-20" }],
			listDate: "2026-12-20",
		});
		expect((await list())[1]?.listDate).toBeNull();
		expect(rig.jobs.logLines(jobId, 0, 100, true).lines.join("\n")).toMatch(
			/The maker's list is from 2026-12-20, \d+ days? ago/,
		);
		expect(readdirSync(join(rig.dir, "uploads"))).toEqual([]);
		expect(
			rig.db
				.select()
				.from(audit)
				.all()
				.some((r) => r.action === "iso.ready.get" && r.target === name),
		).toBe(true);
	});

	test("the same build again on the same day is refused: it is there", async () => {
		await rig.ended((await get({ id: "debian-13" })).jobId);
		await expect(get({ id: "debian-13" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("an image from the maker that names another file is refused like any other", async () => {
		image = qcow2({ backing: "/etc/passwd" });
		const { jobId, name } = await get({ id: "debian-13" });
		expect(await rig.ended(jobId)).toMatchObject({
			state: "failed",
			message: expect.stringContaining("backing file"),
		});
		expect(await rig.image(name)).toBeUndefined();
	});

	test.each([
		{ id: "windows-11" },
		{ id: "debian-13", url: "https://example.com/x.qcow2" },
		{ id: "debian-13", allowLan: true },
	])("a client says nothing but the system: %j", async (input) => {
		await expect(get(input)).rejects.toThrow(/Invalid option|Unrecognized key/);
		expect(asked).toEqual([]);
	});

	test("is off with the download by address", async () => {
		await rig.close();
		rig = await appRig({ features: ["machines"] });
		await expect(get({ id: "debian-13" })).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(list()).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
