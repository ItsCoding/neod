import { describe, expect, it } from "vitest";
import { BackupItemGroup, ItemConfig } from "./backup-items.js";
import {
	ICLOUD_ERROR_TEXT,
	ICLOUD_SIGN_IN_CODES,
	type ICloudAccountConfig,
	ICloudConnectInput,
	ICloudContent,
	ICloudErrorCode,
	ICloudFolder,
	ICloudLastRun,
	ICloudLastRunView,
	ICloudSettings,
	ICloudSummary,
	ICloudUpdateInput,
	icloudReserve,
	resolveICloudSettings,
	storedICloudSettings,
	suggestTargets,
	workerUser,
} from "./icloud.js";
import {
	NOTIFICATION_EVENT_LABEL,
	NotificationEvent,
} from "./notifications.js";
import { EMPTY_STORAGE_LAYOUT } from "./storage-layout.js";

const content = {
	photos: true,
	sharedLibrary: false,
	hidden: false,
	sharedAlbums: false,
	edited: true,
	drive: false,
	driveFolders: [],
};
const connect = {
	email: " Someone@Example.com ",
	password: "p",
	destination: { share: "nas", folder: "Apple/Me" },
	content,
	immich: null,
};

describe("iCloud inputs", () => {
	it("normalises the Apple ID and takes a folder of a share or of this host", () => {
		expect(ICloudConnectInput.parse(connect).email).toBe("someone@example.com");
		expect(
			ICloudConnectInput.safeParse({
				...connect,
				destination: { share: null, folder: "me" },
			}).success,
		).toBe(true);
	});

	it("refuses folder names that leave the folder, hide, or add mount options", () => {
		for (const folder of [
			"",
			"..",
			"a/../b",
			"/a",
			"a/",
			".hidden",
			"a,dst=/",
			'a"b',
			" a",
			"a ",
			"a\nb",
			"a/b/c/d/e/f/g/h/i",
		])
			expect(ICloudFolder.safeParse(folder).success, folder).toBe(false);
		expect(ICloudFolder.parse("Fotos von Jörg/2026")).toBe(
			"Fotos von Jörg/2026",
		);
	});

	it("needs Photos or Drive, Photos for Immich, and a key for Immich", () => {
		expect(ICloudContent.safeParse({ ...content, photos: false }).success).toBe(
			false,
		);
		const immich = { container: "immich_server", port: 2283, library: "" };
		expect(
			ICloudConnectInput.safeParse({
				...connect,
				immich: { ...immich, key: "" },
			}).success,
		).toBe(false);
		expect(
			ICloudConnectInput.safeParse({
				...connect,
				content: { ...content, photos: false, drive: true },
				immich: { ...immich, key: "k" },
			}).success,
		).toBe(false);
		expect(
			ICloudConnectInput.safeParse({
				...connect,
				immich: { ...immich, key: "k" },
			}).success,
		).toBe(true);
	});

	it("has a text for every error and pauses only on sign-in errors", () => {
		for (const code of ICloudErrorCode.options)
			expect(ICLOUD_ERROR_TEXT[code].length).toBeGreaterThan(5);
		for (const code of [
			"network",
			"apple_unavailable",
			"adp_approval",
		] as const)
			expect(ICLOUD_SIGN_IN_CODES.has(code)).toBe(false);
	});

	it("says a worker that did not start as that, not as an Immich answer", () => {
		expect(ICloudErrorCode.safeParse("worker_start").success).toBe(true);
		expect(ICLOUD_ERROR_TEXT.worker_start).toMatch(/could not be started/);
		expect(ICLOUD_ERROR_TEXT.worker_start).not.toMatch(/Immich/);
		expect(ICLOUD_SIGN_IN_CODES.has("worker_start")).toBe(false);
	});

	it("is an item configuration in its own group, without a password", () => {
		const { password: _password, ...settings } = connect;
		expect(ItemConfig.safeParse({ kind: "icloud", ...settings }).success).toBe(
			true,
		);
		expect(ItemConfig.safeParse({ kind: "icloud", ...connect }).success).toBe(
			false,
		);
		expect(BackupItemGroup.parse("cloud")).toBe("cloud");
	});
});

describe("the heads-up setting", () => {
	const stored = {
		email: "me@example.com",
		destination: { share: null, folder: "me" },
		content,
		immich: null,
	};

	it("is not part of the stored settings (the release before this one parses them strictly); the inputs may carry it", () => {
		expect(ICloudSettings.safeParse(stored).success).toBe(true);
		expect(
			ICloudSettings.safeParse({ ...stored, notifyBefore: false }).success,
		).toBe(false);
		// the connect and update inputs may leave it out
		expect(ICloudConnectInput.safeParse(connect).success).toBe(true);
		expect(
			ICloudUpdateInput.safeParse({
				destination: connect.destination,
				content,
				immich: null,
			}).success,
		).toBe(true);
		expect(
			ICloudConnectInput.safeParse({ ...connect, notifyBefore: "yes" }).success,
		).toBe(false);
	});

	it("is a notification event with words for the owner", () => {
		expect(NotificationEvent.options).toContain("icloud.starting");
		expect(NOTIFICATION_EVENT_LABEL["icloud.starting"].title).toMatch(/iCloud/);
	});
});

describe("what was saved", () => {
	const old = {
		at: 1,
		checked: 3,
		downloaded: 2,
		bytes: 10,
		skippedCount: 0,
		skipped: [],
		versionsBytes: null,
		notes: [],
		immich: null,
	};

	it("is optional on what the page shows of a run, and never part of the stored run", () => {
		const parsed = ICloudLastRunView.parse(old);
		expect(parsed.summary).toBeUndefined();
		expect(parsed.durationMs).toBeUndefined();
		// the stored run stays what the release before this one parses strictly
		expect(ICloudLastRun.safeParse({ ...old, durationMs: 1 }).success).toBe(
			false,
		);
	});

	it("holds the parts that were chosen, each optional, and nothing else", () => {
		const summary = {
			photos: { items: 3, fresh: 1, bytes: 10 },
			albums: { count: 2, names: ["a", "b"] },
		};
		expect(
			ICloudLastRunView.parse({ ...old, durationMs: 5, summary }),
		).toMatchObject({ durationMs: 5, summary });
		expect(ICloudSummary.safeParse({ photos: { items: 1 } }).success).toBe(
			false,
		);
		// a later release may add a part: this one ignores it
		expect(ICloudSummary.parse({ extra: 1, favorites: 2 })).toEqual({
			favorites: 2,
		});
		expect(
			ICloudSummary.safeParse({
				albums: { count: 21, names: Array.from({ length: 21 }, () => "a") },
			}).success,
		).toBe(false);
	});
});

describe("the free space neod keeps", () => {
	const GiB = 2 ** 30;
	it("is small where only the archive lives, large where neod itself lives", () => {
		expect(icloudReserve(4000 * GiB, false)).toBe(256 * 2 ** 20);
		expect(icloudReserve(100 * GiB, true)).toBe(10 * GiB);
		expect(icloudReserve(1000 * GiB, true)).toBe(100 * GiB);
	});
});

describe("separate folders for Drive and Photos", () => {
	const both = { ...content, drive: true };
	const drive = { place: "home", share: null, folder: "iCloud Drive" } as const;
	const photos = {
		place: "share",
		share: "private",
		folder: "Pictures/iCloud",
	} as const;
	const { destination: _legacy, ...base } = connect;

	it("reads a row stored before as one legacy folder and writes it back as it was", () => {
		const stored = ICloudSettings.parse({
			email: "me@example.com",
			destination: { share: null, folder: "me" },
			content,
			immich: null,
		});
		const account = resolveICloudSettings(stored);
		expect(account).toMatchObject({
			legacy: { share: null, folder: "me" },
			drive: null,
			photos: null,
		});
		expect(storedICloudSettings(account as ICloudAccountConfig)).toEqual(
			stored,
		);
	});

	it("takes only Drive, only Photos, or both, as far as they are chosen", () => {
		for (const input of [
			{ ...base, content: both, drive, photos },
			{ ...base, content: { ...content, photos: false, drive: true }, drive },
			{ ...base, content, photos },
		])
			expect(ICloudConnectInput.safeParse(input).success).toBe(true);
	});

	it("refuses no folder, a folder that is not chosen, both ways at once and folders inside each other", () => {
		for (const input of [
			base,
			{ ...base, content: both, photos },
			{ ...base, content, drive, photos },
			{ ...base, content, photos, destination: connect.destination },
			{
				...base,
				content: both,
				drive,
				photos: { ...drive, folder: "iCloud Drive/Pics" },
			},
			{ ...base, content, photos: { ...photos, folder: "a/../b" } },
			{
				...base,
				content,
				photos: { place: "home", share: "nas", folder: "a" },
			},
			{
				...base,
				content,
				photos: { place: "share", share: null, folder: "a" },
			},
		])
			expect(
				ICloudConnectInput.safeParse(input).success,
				JSON.stringify(input),
			).toBe(false);
	});

	it("compares the folders of one share without regard to case", () => {
		for (const input of [
			{
				...base,
				content: both,
				drive: { ...photos, folder: "Pictures" },
				photos,
			},
			{
				...base,
				content: both,
				drive: { ...photos, folder: "pictures/ICLOUD" },
				photos,
			},
			{
				...base,
				content: both,
				drive: { ...photos, folder: "pictures" },
				photos,
			},
		])
			expect(
				ICloudConnectInput.safeParse(input).success,
				JSON.stringify(input),
			).toBe(false);
		// two folders that really differ are fine, also in different shares or places
		expect(
			ICloudConnectInput.safeParse({
				...base,
				content: both,
				drive: { ...photos, folder: "Pictures2" },
				photos,
			}).success,
		).toBe(true);
	});

	it("refuses a stored row that is not a consistent choice", () => {
		const row = { email: "me@example.com", content, immich: null };
		expect(resolveICloudSettings(ICloudSettings.parse(row))).toBeNull();
		expect(
			resolveICloudSettings(
				ICloudSettings.parse({
					...row,
					photos,
					destination: connect.destination,
				}),
			),
		).toBeNull();
		expect(
			resolveICloudSettings(ICloudSettings.parse({ ...row, photos })),
		).toMatchObject({
			photos,
			drive: null,
			legacy: null,
		});
	});

	it("suggests Drive in the home folder and Photos on the Home share, else in the home folder", () => {
		expect(
			suggestTargets({ ...EMPTY_STORAGE_LAYOUT, homeShare: "private" }),
		).toEqual({
			drive: { place: "home", share: null, folder: "iCloud Drive" },
			photos: { place: "share", share: "private", folder: "Pictures/iCloud" },
		});
		expect(suggestTargets(EMPTY_STORAGE_LAYOUT)).toEqual({
			drive: { place: "home", share: null, folder: "iCloud Drive" },
			photos: { place: "home", share: null, folder: "Pictures/iCloud" },
		});
	});

	describe("workerUser", () => {
		const ids = {
			neo: "990:990",
			login: { uid: 1000, gid: 1000 },
			stacksGid: 991,
		};
		const layout = {
			...EMPTY_STORAGE_LAYOUT,
			homeShare: "private",
			neoShare: "nas",
		};
		it("is the login user with neo-stacks for a target in the home folder", () => {
			expect(workerUser({ drive, photos: null }, layout, ids)).toEqual({
				user: "1000:1000",
				groupAdd: [991],
			});
		});
		it("is the login user for a target on the Home share (a mix included)", () => {
			expect(workerUser({ drive: null, photos }, layout, ids).user).toBe(
				"1000:1000",
			);
		});
		it("is neo for targets on other shares only", () => {
			expect(
				workerUser(
					{ drive: null, photos: { ...photos, share: "nas" } },
					layout,
					ids,
				),
			).toEqual({ user: "990:990", groupAdd: [] });
		});
		it("never runs as root", () => {
			expect(() =>
				workerUser({ drive, photos: null }, layout, {
					...ids,
					login: { uid: 0, gid: 0 },
				}),
			).toThrow(RangeError);
			expect(() =>
				workerUser({ drive, photos: null }, layout, { ...ids, stacksGid: 0 }),
			).toThrow(RangeError);
		});
	});
});
