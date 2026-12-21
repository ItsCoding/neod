import { describe, expect, it } from "vitest";
import { icloudFolders, overlaps } from "./paths.js";

const roots = { local: "/srv/icloud", shares: "/mnt/neo" };

describe("overlaps", () => {
	it("is true for the same folder and for one inside the other, either way round", () => {
		expect(overlaps("/mnt/neo/nas/a", "/mnt/neo/nas/a")).toBe(true);
		expect(overlaps("/mnt/neo/nas/a/b", "/mnt/neo/nas/a")).toBe(true);
		expect(overlaps("/mnt/neo/nas/a", "/mnt/neo/nas/a/b")).toBe(true);
		expect(overlaps("/mnt/neo/nas/ab", "/mnt/neo/nas/a")).toBe(false);
	});

	it("does not tell the case of a name: a share can be case-insensitive", () => {
		expect(
			overlaps("/mnt/neo/nas/Pictures", "/mnt/neo/nas/pictures/iCloud"),
		).toBe(true);
		expect(overlaps("/mnt/neo/nas/PICTURES", "/mnt/neo/nas/pictures")).toBe(
			true,
		);
		expect(overlaps("/mnt/neo/nas/Pictures2", "/mnt/neo/nas/pictures")).toBe(
			false,
		);
	});
});

describe("icloudFolders", () => {
	const share = (folder: string) =>
		({ place: "share", share: "nas", folder }) as const;
	const home = { place: "home", share: null, folder: "iCloud Drive" } as const;

	it("names the legacy folder", () => {
		expect(
			icloudFolders(roots, {
				legacy: { share: null, folder: "me" },
				drive: null,
				photos: null,
			}),
		).toEqual(["/srv/icloud/me"]);
		expect(
			icloudFolders(roots, {
				legacy: { share: "nas", folder: "me" },
				drive: null,
				photos: null,
			}),
		).toEqual(["/mnt/neo/nas/me"]);
	});

	it("names both folders of an account that keeps Drive and Photos apart, and leaves out a folder in the home folder", () => {
		expect(
			icloudFolders(roots, {
				legacy: null,
				drive: share("Drive"),
				photos: share("Pictures/iCloud"),
			}),
		).toEqual(["/mnt/neo/nas/Drive", "/mnt/neo/nas/Pictures/iCloud"]);
		expect(
			icloudFolders(roots, {
				legacy: null,
				drive: home,
				photos: share("Pictures/iCloud"),
			}),
		).toEqual(["/mnt/neo/nas/Pictures/iCloud"]);
	});

	it("names nothing when iCloud is not connected", () => {
		expect(icloudFolders(roots, null)).toEqual([]);
	});
});
