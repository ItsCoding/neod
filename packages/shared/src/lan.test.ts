import { describe, expect, test } from "vitest";
import {
	GraphPositionInput,
	LanAddInput,
	LanDevice,
	LanMac,
	LanSettings,
	LanUpdateInput,
	MacInput,
	normalizeMac,
	WakeState,
} from "./lan.js";

describe("normalizeMac", () => {
	test.each([
		["AA:BB:CC:DD:EE:FF", "aa:bb:cc:dd:ee:ff"],
		["aa-bb-cc-dd-ee-ff", "aa:bb:cc:dd:ee:ff"],
		["AABBCCDDEEFF", "aabbccddeeff".replace(/(..)(?!$)/g, "$1:")],
		["  00:11:22:00:00:01 ", "00:11:22:00:00:01"],
	])("%s", (raw, mac) => expect(normalizeMac(raw)).toBe(mac));

	test.each([
		"",
		"aa:bb:cc:dd:ee",
		"aa:bb:cc:dd:ee:ff:00",
		"aa:bb-cc:dd-ee:ff",
		"gg:bb:cc:dd:ee:ff",
		"aa:bb:cc:dd:ee:f",
	])("refuses %j", (raw) => expect(normalizeMac(raw)).toBeNull());
});

describe("MacInput", () => {
	test("normalises", () => {
		expect(MacInput.parse({ mac: "00-11-22-00-00-01" })).toEqual({
			mac: "00:11:22:00:00:01",
		});
	});
	test.each([
		"nope",
		"ff:ff:ff:ff:ff:ff",
		"01:00:5e:00:00:01",
		"00:00:00:00:00:00",
	])("refuses %s", (mac) =>
		expect(MacInput.safeParse({ mac }).success).toBe(false),
	);
	test("a private MAC is a device", () => {
		expect(LanMac.safeParse("da:a1:19:00:00:01").success).toBe(true);
	});
});

describe("LanAddInput", () => {
	const ok = { name: "Gaming PC", mac: "00:11:22:00:00:01" };
	test("accepts and trims", () => {
		expect(LanAddInput.parse({ ...ok, name: "  Gaming PC " }).name).toBe(
			"Gaming PC",
		);
		expect(LanAddInput.parse({ ...ok, kind: "console", note: "x" }).kind).toBe(
			"console",
		);
	});
	test.each([
		["an empty name", { name: "  " }],
		["a long name", { name: "x".repeat(64) }],
		["a control character", { name: "a\u0007b" }],
		["a bidi override", { name: "a‮b" }],
		["a zero-width joiner", { name: "a‍b" }],
		["a bad MAC", { mac: "zz" }],
		["a bad kind", { kind: "fridge" }],
		["a long note", { note: "x".repeat(501) }],
	])("refuses %s", (_what, over) =>
		expect(LanAddInput.safeParse({ ...ok, ...over }).success).toBe(false),
	);
});

describe("LanUpdateInput", () => {
	const mac = "00:11:22:00:00:01";
	test("accepts the clearing values", () => {
		expect(
			LanUpdateInput.safeParse({ mac, name: null, kind: null, note: null })
				.success,
		).toBe(true);
		expect(LanUpdateInput.safeParse({ mac, name: "" }).success).toBe(true);
	});
	test("refuses a long or control name", () => {
		expect(
			LanUpdateInput.safeParse({ mac, name: "x".repeat(64) }).success,
		).toBe(false);
		expect(LanUpdateInput.safeParse({ mac, name: "a\nb" }).success).toBe(false);
		expect(LanUpdateInput.safeParse({ mac, name: "a‮b" }).success).toBe(false);
	});
});

describe("GraphPositionInput", () => {
	test.each([
		"device:a4:bb:6d:00:00:18",
		"vm:win11",
		"docker:bridge",
		"seg:br0",
		"peer:laptop",
		"internet",
		"router",
		"neo",
	])("accepts %s", (id) =>
		expect(GraphPositionInput.safeParse({ id, x: 1, y: -2 }).success).toBe(
			true,
		),
	);

	test.each([
		"",
		"device:",
		"x:foo",
		"neo2",
		"router\n",
		`vm:${"a".repeat(80)}`,
		"vm:a b",
		"device:a\u0007",
	])("refuses the id %j", (id) =>
		expect(GraphPositionInput.safeParse({ id, x: 1, y: 1 }).success).toBe(
			false,
		),
	);

	test.each([
		[Number.NaN, 0],
		[Number.POSITIVE_INFINITY, 0],
		[0, 100_001],
		[-100_001, 0],
	])("refuses x=%s y=%s", (x, y) =>
		expect(GraphPositionInput.safeParse({ id: "neo", x, y }).success).toBe(
			false,
		),
	);
});

describe("settings and states", () => {
	test("sweepMinutes is 0 to 60", () => {
		for (const sweepMinutes of [0, 1, 5, 60])
			expect(
				LanSettings.safeParse({ sweepMinutes, mutePrivate: false }).success,
			).toBe(true);
		for (const sweepMinutes of [-1, 61, 1.5])
			expect(
				LanSettings.safeParse({ sweepMinutes, mutePrivate: false }).success,
			).toBe(false);
	});

	test("a device and a wake state round-trip", () => {
		const device = {
			mac: "00:11:22:00:00:01",
			name: null,
			autoName: "pc",
			autoSource: "dns",
			displayName: "pc",
			maker: null,
			kind: null,
			note: null,
			pinned: false,
			manual: false,
			known: true,
			isNew: false,
			privateMac: false,
			online: false,
			firstSeen: 1,
			lastSeen: null,
			ipv4: "192.168.1.31",
			ipv6: [],
			vm: null,
			isGateway: false,
			graphX: null,
			graphY: null,
		};
		expect(LanDevice.parse(device)).toEqual(device);
		const wake = { state: "waiting", sentAt: 5, answeredAfterMs: null };
		expect(WakeState.parse(wake)).toEqual(wake);
	});
});
