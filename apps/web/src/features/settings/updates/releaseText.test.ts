import type { NeoUpdateRun } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	activeStep,
	channelOfVersion,
	checkedAgo,
	isLessStable,
	isMoreStable,
	signedByLine,
	stepStatuses,
} from "./releaseText";

const run = (over: Partial<NeoUpdateRun> = {}): NeoUpdateRun => ({
	id: "0123456789abcdef",
	kind: "update",
	fromVersion: "1.0.0",
	toVersion: "1.1.0",
	state: "preparing",
	dbCopy: null,
	fromMigrations: 1,
	toMigrations: 2,
	message: null,
	startedAt: 1,
	finishedAt: null,
	source: "feed",
	channel: "release",
	signedBy: "1EA499032C73CC22",
	reason: null,
	...over,
});

describe("channels", () => {
	it("orders them by how much is tested", () => {
		expect(isLessStable("release", "beta")).toBe(true);
		expect(isLessStable("beta", "nightly")).toBe(true);
		expect(isLessStable("nightly", "release")).toBe(false);
		expect(isMoreStable("nightly", "beta")).toBe(true);
		expect(isLessStable("beta", "beta")).toBe(false);
	});

	it("names the channel of a version", () => {
		expect(channelOfVersion("1.2.3")).toBe("release");
		expect(channelOfVersion("1.2.3-beta.1")).toBe("beta");
		expect(channelOfVersion("1.2.3-rc.2")).toBe("beta");
		expect(channelOfVersion("1.2.4-nightly.202701011000.gabc1234")).toBe(
			"nightly",
		);
		expect(channelOfVersion("0.0.0-abc1234")).toBe("local");
	});
});

describe("signedByLine", () => {
	it("says who signed, from the key the server checked", () => {
		expect(signedByLine("release", "AAAAAAAAAAAAAAAA")).toBe(
			"Signed with neod's release key (AAAAAAAAAAAAAAAA)",
		);
		expect(signedByLine("nightly", "BBBBBBBBBBBBBBBB")).toBe(
			"Signed with the nightly key (BBBBBBBBBBBBBBBB)",
		);
		expect(signedByLine("local", "CCCCCCCCCCCCCCCC")).toBe(
			"Signed on the owner's machine (CCCCCCCCCCCCCCCC)",
		);
	});
});

describe("checkedAgo", () => {
	it("reads in minutes, hours and days", () => {
		const now = 10_000_000_000;
		expect(checkedAgo(now - 20_000, now)).toBe("just now");
		expect(checkedAgo(now - 60_000, now)).toBe("1 minute ago");
		expect(checkedAgo(now - 14 * 60_000, now)).toBe("14 minutes ago");
		expect(checkedAgo(now - 3 * 3_600_000, now)).toBe("3 hours ago");
		expect(checkedAgo(now - 2 * 86_400_000, now)).toBe("2 days ago");
	});
});

describe("activeStep", () => {
	const none = { pending: null, upload: null };
	it("follows what the server shows", () => {
		const base = { restarted: false, reconnecting: false };
		expect(activeStep({ run: run(), state: none, ...base })).toBe("download");
		expect(
			activeStep({
				run: run(),
				state: {
					pending: null,
					upload: {
						uploadId: "a".repeat(32),
						fileName: "f",
						receivedBytes: 10,
						sizeBytes: 10,
					},
				},
				...base,
			}),
		).toBe("check");
		expect(
			activeStep({
				run: run({ source: "upload" }),
				state: none,
				...base,
			}),
		).toBe("copy");
		expect(
			activeStep({ run: run({ dbCopy: "x.db" }), state: none, ...base }),
		).toBe("root");
		expect(
			activeStep({ run: run({ state: "running" }), state: none, ...base }),
		).toBe("install");
		expect(
			activeStep({
				run: run({ state: "running" }),
				state: none,
				restarted: true,
				reconnecting: true,
			}),
		).toBe("restart");
		expect(
			activeStep({
				run: run({ state: "running" }),
				state: none,
				restarted: true,
				reconnecting: false,
			}),
		).toBe("health");
	});

	it("marks what is before the active step done and what is after todo", () => {
		const status = stepStatuses("copy");
		expect(status.download).toBe("done");
		expect(status.check).toBe("done");
		expect(status.copy).toBe("active");
		expect(status.root).toBe("todo");
		expect(status.health).toBe("todo");
	});
});
