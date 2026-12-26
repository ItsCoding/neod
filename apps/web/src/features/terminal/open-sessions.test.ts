import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { detailOf, placesOf, rowStand, span } from "./open-sessions";

const me: DeviceInfo = { id: "me", label: "Firefox", kind: "desktop" };
const phone: DeviceInfo = { id: "p", label: "Pixel", kind: "phone" };
const laptop: DeviceInfo = { id: "l", label: "Laptop", kind: "desktop" };
const NOW = 10_000_000_000;
const MIN = 60_000;

const attachment = (device: DeviceInfo) => ({
	device,
	attachedAt: NOW,
});
const session = (over: Partial<TerminalSession> = {}): TerminalSession =>
	({
		id: "abcde12345",
		target: "host",
		user: "user",
		cwd: "/home/user",
		paneCommand: "bash",
		lastActivityAt: NOW - 12 * MIN,
		state: "running",
		controller: null,
		mirrors: [],
		...over,
	}) as TerminalSession;
const stand = (over: Partial<Parameters<typeof rowStand>[0]> = {}) =>
	rowStand({ session: session(), device: me, now: NOW, ...over }).text;

describe("how a row stands", () => {
	test("an idle shell is quiet since the last thing typed into it", () => {
		expect(stand()).toBe("Quiet for 12 min");
		expect(stand({ session: session({ lastActivityAt: NOW - 1000 }) })).toBe(
			"Quiet",
		);
		expect(span(NOW - 2 * 60 * MIN, NOW)).toBe("2 h");
		expect(span(NOW - 50 * 60 * MIN, NOW)).toBe("2 d");
	});

	test("a program makes it working, and Claude says for itself", () => {
		expect(stand({ session: session({ paneCommand: "apt" }) })).toBe("Working");
		expect(
			stand({ session: session({ paneCommand: "claude" }), claude: "idle" }),
		).toBe("Quiet for 12 min");
		expect(stand({ claude: "busy" })).toBe("Working");
		// a shell neod keeps shows no folder and no program
		expect(
			stand({ session: session({ paneCommand: "docker", cwd: "" }) }),
		).toBe("Quiet for 12 min");
	});

	test("says where else it is open, and who only reads", () => {
		const at = (device: DeviceInfo) =>
			stand({ session: session({ controller: attachment(device) as never }) });
		expect(at(phone)).toBe("Open on your phone");
		expect(at(laptop)).toBe("Open on your computer");
		// this device's own says what runs there, like any other
		expect(at(me)).toBe("Quiet for 12 min");
		expect(
			stand({
				session: session({ mirrors: [attachment(laptop) as never] }),
			}),
		).toBe("Read-only by Laptop");
		expect(
			stand({ session: session({ mirrors: [attachment(me) as never] }) }),
		).toBe("Read-only here");
	});

	test("a place that cannot be reached says so before anything else", () => {
		expect(
			rowStand({
				session: session({ paneCommand: "apt" }),
				device: me,
				now: NOW,
				unreachable: "Machine off",
			}),
		).toEqual({ tone: "warn", text: "Machine off" });
	});
});

describe("the second line", () => {
	test("is the place, then the command in its folder, home as ~", () => {
		expect(detailOf(session({ cwd: "/home/user/shop" }), "web-01")).toEqual({
			place: "web-01",
			what: "bash in ~/shop",
		});
		expect(detailOf(session(), "This host").what).toBe("bash in ~");
		expect(detailOf(session({ user: "root", cwd: "/root/x" }), "h").what).toBe(
			"bash in ~/x",
		);
		expect(detailOf(session({ cwd: "" }), "Container").what).toBe("bash");
		expect(detailOf(session({ cwd: "", paneCommand: null }), "c").what).toBe(
			"",
		);
	});
});

test("the places to filter by, each with how many are open there", () => {
	const list = [
		session({ id: "a", target: "host" }),
		session({ id: "b", target: "web-01" }),
		session({ id: "c", target: "host" }),
	];
	expect(placesOf(list, (t) => (t === "host" ? "This host" : t))).toEqual([
		{ id: "host", label: "This host", count: 2 },
		{ id: "web-01", label: "web-01", count: 1 },
	]);
});
