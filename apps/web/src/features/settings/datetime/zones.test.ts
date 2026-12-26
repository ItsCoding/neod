import { describe, expect, it } from "vitest";
import {
	apartText,
	deviceZoneIn,
	offsetLabel,
	sameZone,
	zoneDate,
	zoneTime,
} from "./zones";

const ZONES = ["Asia/Kolkata", "Europe/Berlin", "Europe/Lisbon", "UTC"];
// 2026-12-18 13:05:09 UTC
const AT = Date.UTC(2026, 11, 18, 13, 5, 9);

describe("the zone of this device in the host's list", () => {
	it("is the same name where the host has it", () => {
		expect(deviceZoneIn("Europe/Lisbon", ZONES)).toBe("Europe/Lisbon");
	});

	it("is the host's name of it where the browser uses an older one", () => {
		expect(deviceZoneIn("Asia/Calcutta", ZONES)).toBe("Asia/Kolkata");
		expect(deviceZoneIn("Etc/UTC", ZONES)).toBe("UTC");
	});

	it("is null where the host has none for it, or the browser's is unknown", () => {
		expect(deviceZoneIn("Pacific/Auckland", ZONES)).toBeNull();
		expect(deviceZoneIn("", ZONES)).toBeNull();
	});

	it("counts two names of one zone as the same", () => {
		expect(sameZone("Asia/Calcutta", "Asia/Kolkata")).toBe(true);
		expect(sameZone("Europe/Berlin", "Europe/Lisbon")).toBe(false);
		expect(sameZone("Not/AZone", "Not/AZone")).toBe(true);
	});
});

describe("times in a zone", () => {
	it("says the offset from UTC at that moment", () => {
		expect(offsetLabel("Europe/Berlin", AT)).toBe("UTC+1");
		expect(offsetLabel("Europe/Berlin", Date.UTC(2026, 6, 1))).toBe("UTC+2");
		expect(offsetLabel("UTC", AT)).toBe("UTC");
		expect(offsetLabel("Asia/Kolkata", AT)).toBe("UTC+5:30");
		expect(offsetLabel("America/New_York", AT)).toBe("UTC-5");
	});

	it("is empty for a zone this browser does not know", () => {
		expect(offsetLabel("Not/AZone", AT)).toBe("");
		expect(zoneTime("Not/AZone", AT)).not.toBe("");
	});

	it("writes the date and the clock of that zone", () => {
		expect(zoneDate("Europe/Berlin", AT)).toBe("Fri 18 Dec 2026, 14:05");
		expect(zoneTime("Europe/Berlin", AT)).toBe("14:05:09");
	});
});

describe("how far two clocks are apart", () => {
	it.each([
		[0, "1 s apart at most"],
		[900, "1 s apart at most"],
		[42_000, "42 s ahead"],
		[452_000, "7 min 32 s ahead"],
		[-452_000, "7 min 32 s behind"],
		[2 * 3_600_000 + 5 * 60_000, "2 h 5 min ahead"],
		[-3 * 86_400_000, "3 days behind"],
	])("%d ms is %s", (ms, text) => {
		expect(apartText(ms)).toBe(text);
	});
});
