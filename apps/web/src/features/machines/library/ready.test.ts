import type { IsoImage } from "@neo/shared";
import { READY_SYSTEMS, readyImageName } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { formatText, isDiskImageName, originText } from "./disk-images";
import { ageOf, makerDay, newestBuild, systemOfFile } from "./ready";

const build = (over: Partial<IsoImage>): IsoImage => ({
	name: "debian-13-generic-amd64-20261220.qcow2",
	pool: "neo-iso",
	folder: null,
	sizeBytes: 1,
	kind: "disk-image",
	addedAt: 1,
	usedBy: [],
	origin: { kind: "ready", ref: "debian-13" },
	...over,
});

describe("ready systems", () => {
	it("finds the system of every library name, for both processors", () => {
		for (const system of READY_SYSTEMS)
			for (const arch of ["x86_64", "aarch64"] as const)
				expect(systemOfFile(readyImageName(system, arch, "20261229"))).toBe(
					system.id,
				);
		expect(systemOfFile("debian-13-generic-amd64.qcow2")).toBeUndefined();
		expect(systemOfFile("mine-20261229.qcow2")).toBeUndefined();
	});

	it("takes the newest whole build, and this server's before another box's", () => {
		const isos = [
			build({ name: "old", addedAt: 1 }),
			build({ name: "there", addedAt: 5, box: "abcdefabcdef" as never }),
			build({ name: "here", addedAt: 5 }),
			build({ name: "half", addedAt: 9, incomplete: true }),
			build({ name: "on its way", addedAt: 9, copying: true }),
			build({ name: "mine", addedAt: 9, origin: { kind: "upload" } }),
		];
		expect(newestBuild(isos, "debian-13", "x86_64")?.name).toBe("here");
		expect(newestBuild(isos, "debian-12", "x86_64")).toBeUndefined();
	});

	it("takes this server's copy of the same build, whenever the other box got it", () => {
		const made = (makerDate: string) => ({
			kind: "ready" as const,
			ref: "debian-13",
			makerDate,
		});
		const two = "abcdefabcdef" as never;
		const here = build({ addedAt: 1, origin: made("2026-12-17") });
		const there = build({ addedAt: 9, box: two, origin: made("2026-12-17") });
		const newer = build({
			name: "debian-13-generic-amd64-20261228.qcow2",
			addedAt: 5,
			box: two,
			origin: made("2026-12-27"),
		});
		expect(newestBuild([there, here], "debian-13", "x86_64")).toBe(here);
		// a newer build is another one, wherever it lies
		expect(newestBuild([here, newer], "debian-13", "x86_64")).toBe(newer);
	});

	it("never takes a build for another processor", () => {
		const arm = build({
			name: "debian-13-generic-arm64-20261228.qcow2",
			addedAt: 9,
		});
		expect(newestBuild([arm], "debian-13", "x86_64")).toBeUndefined();
		expect(newestBuild([arm], "debian-13", "aarch64")).toBe(arm);
		expect(newestBuild([arm, build({})], "debian-13", "x86_64")?.name).toBe(
			"debian-13-generic-amd64-20261220.qcow2",
		);
	});

	it("says how old a list is", () => {
		const now = Date.UTC(2026, 11, 29, 10);
		expect(ageOf("2026-12-29", now)).toBe("today");
		expect(ageOf("2026-12-28", now)).toBe("1 day old");
		expect(ageOf("2026-12-17", now)).toBe("12 days old");
	});
});

describe("what is said of a disk image", () => {
	it("names the format, or that it is not known yet", () => {
		expect(formatText(build({ checked: true, format: "vmdk" }))).toBe("VMDK");
		expect(
			formatText(build({ checked: true, format: "qcow2", compressed: true })),
		).toBe("QCOW2, compressed");
		expect(formatText(build({ checked: true, compressed: true }))).toBe(
			"Compressed, checked when used",
		);
		expect(formatText(build({ checked: false }))).toBe("Not checked yet");
	});

	it("names where it is from", () => {
		expect(originText(build({ origin: { kind: "upload" } }))).toBe("Uploaded");
		expect(originText(build({ origin: { kind: "address" } }))).toBe(
			"From a web address",
		);
		expect(
			originText(build({ origin: { kind: "machine", ref: "base" } })),
		).toBe("Made from base");
		expect(
			originText(
				build({
					origin: {
						kind: "ready",
						ref: "debian-13",
						makerDate: "2026-12-17",
					},
				}),
			),
		).toBe(`Debian 13, made on ${makerDay("2026-12-17")}`);
		expect(originText(build({ origin: undefined }))).toBeNull();
	});

	it("knows by the name which tab a new file goes to", () => {
		expect(isDiskImageName("a.qcow2")).toBe(true);
		expect(isDiskImageName("a.img.xz")).toBe(true);
		expect(isDiskImageName("debian.iso")).toBe(false);
		expect(isDiskImageName("virtio-win.img")).toBe(false);
	});
});
