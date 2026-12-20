import { describe, expect, it } from "vitest";
import { BackupItemGroup, ItemConfig } from "./backup-items.js";
import {
	ICLOUD_ERROR_TEXT,
	ICLOUD_SIGN_IN_CODES,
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
} from "./icloud.js";
import {
	NOTIFICATION_EVENT_LABEL,
	NotificationEvent,
} from "./notifications.js";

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
