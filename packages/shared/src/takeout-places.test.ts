import { describe, expect, it } from "vitest";
import { EMPTY_STORAGE_LAYOUT, type StorageLayout } from "./storage-layout.js";
import {
	suggestTakeout,
	TakeoutFoldersInput,
	TakeoutLocation,
	TakeoutMoveInput,
	TakeoutSettings,
	takeoutFoldersProblem,
	takeoutPlace,
	takeoutRunsAsLogin,
	takeoutWorkerUser,
} from "./takeout.js";

const withHomeShare: StorageLayout = {
	...EMPTY_STORAGE_LAYOUT,
	homeShare: "nas",
};
const ids = { neo: "990:990", login: { uid: 1000, gid: 1001 }, stacksGid: 991 };

const legacy = { share: null, folder: "copy" };
const home = {
	place: "home",
	share: null,
	folder: "Pictures/Google Photos",
} as const;
const onNas = {
	place: "share",
	share: "nas",
	folder: "Pictures/Google Photos",
} as const;
const onOther = { place: "share", share: "private", folder: "g" } as const;

describe("the place of a location", () => {
	it("reads a row without a place by its share: no share is /srv/takeout, a share is a share", () => {
		expect(TakeoutLocation.parse(legacy)).toEqual(legacy);
		expect(takeoutPlace(legacy)).toBe("local");
		expect(takeoutPlace({ share: "nas" })).toBe("share");
		expect(takeoutPlace(home)).toBe("home");
		expect(takeoutPlace(onNas)).toBe("share");
	});

	it("keeps a legacy settings row as it is stored", () => {
		const row = {
			source: legacy,
			archive: { share: "nas", folder: "copy" },
			archiveId: null,
			immich: null,
		};
		expect(TakeoutSettings.parse(row)).toEqual(row);
	});

	it("takes a home folder and a share folder, and refuses the mix", () => {
		expect(TakeoutLocation.safeParse(home).success).toBe(true);
		expect(TakeoutLocation.safeParse(onNas).success).toBe(true);
		expect(
			TakeoutLocation.safeParse({ place: "home", share: "nas", folder: "x" })
				.success,
		).toBe(false);
		expect(
			TakeoutLocation.safeParse({ place: "share", share: null, folder: "x" })
				.success,
		).toBe(false);
		expect(
			TakeoutLocation.safeParse({ place: "home", share: null, folder: "../x" })
				.success,
		).toBe(false);
		expect(
			TakeoutFoldersInput.safeParse({ place: "home", share: "nas", folder: "" })
				.success,
		).toBe(false);
		expect(
			TakeoutFoldersInput.safeParse({ place: "home", share: null, folder: "" })
				.success,
		).toBe(true);
	});

	it("moves a copy to the home folder or a share, never to /srv/takeout", () => {
		expect(TakeoutMoveInput.safeParse({ archive: home }).success).toBe(true);
		expect(TakeoutMoveInput.safeParse({ archive: onNas }).success).toBe(true);
		expect(TakeoutMoveInput.safeParse({ archive: legacy }).success).toBe(false);
		expect(
			TakeoutMoveInput.safeParse({ archive: home, extra: 1 }).success,
		).toBe(false);
	});
});

describe("suggestions", () => {
	it("puts the Takeout in Downloads and the copy next to the iCloud photos", () => {
		expect(suggestTakeout(EMPTY_STORAGE_LAYOUT)).toEqual({
			source: { place: "home", share: null, folder: "Downloads/Takeout" },
			archive: home,
		});
		expect(suggestTakeout(withHomeShare).archive).toEqual(onNas);
	});
});

describe("who the worker is", () => {
	it("is the login user for a copy in the home folder or on the Home share, with the group neo-stacks", () => {
		for (const archive of [home, onNas]) {
			expect(takeoutRunsAsLogin(archive, withHomeShare)).toBe(true);
			expect(takeoutWorkerUser(archive, withHomeShare, ids)).toEqual({
				user: "1000:1001",
				groupAdd: [991],
			});
		}
	});

	it("is neo for the legacy folder and for a share that is not the Home share", () => {
		for (const archive of [legacy, onOther, onNas]) {
			const layout = archive === onNas ? EMPTY_STORAGE_LAYOUT : withHomeShare;
			expect(takeoutRunsAsLogin(archive, layout)).toBe(false);
			expect(takeoutWorkerUser(archive, layout, ids)).toEqual({
				user: "990:990",
				groupAdd: [],
			});
		}
	});

	it("is never root", () => {
		for (const bad of [
			{ ...ids, login: { uid: 0, gid: 1001 } },
			{ ...ids, login: { uid: 1000, gid: 0 } },
			{ ...ids, stacksGid: 0 },
			{ ...ids, stacksGid: Number.NaN },
		])
			expect(() => takeoutWorkerUser(home, withHomeShare, bad)).toThrow(
				RangeError,
			);
	});

	it("wants the copy of a Takeout in the home folder to be the login user's too", () => {
		const source = {
			place: "home",
			share: null,
			folder: "Downloads/Takeout",
		} as const;
		expect(
			takeoutFoldersProblem(source, home, EMPTY_STORAGE_LAYOUT),
		).toBeNull();
		expect(takeoutFoldersProblem(source, onNas, withHomeShare)).toBeNull();
		expect(takeoutFoldersProblem(source, onNas, EMPTY_STORAGE_LAYOUT)).toMatch(
			/Home share/,
		);
		expect(takeoutFoldersProblem(source, legacy, withHomeShare)).toMatch(
			/Home share/,
		);
		// a Takeout on a share is read by neo or the login user alike
		expect(takeoutFoldersProblem(onOther, legacy, withHomeShare)).toBeNull();
	});
});
