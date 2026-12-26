import { PRESET } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { changesOf, type Draft, warningsOf } from "./changes";

const draft = (): Draft => ({
	levels: structuredClone(PRESET.levels),
	extraLan: [],
	signin: structuredClone(PRESET.signin),
});

describe("changesOf", () => {
	it("is empty for the same draft, and blank ranges are not changes", () => {
		const form = draft();
		form.extraLan = ["  "];
		expect(changesOf(draft(), form)).toEqual([]);
	});

	it("calls the home network by the name the approval screens use, in the row of new browsers", () => {
		const form = draft();
		form.signin.lan.newDevices = "cli";
		expect(changesOf(draft(), form)).toEqual([
			"New browsers on Home network: Devices, button or command → Command only",
		]);
	});

	it("says each changed rule in words, with the old and the new value", () => {
		const form = draft();
		form.signin.internet.allowed = !form.signin.internet.allowed;
		form.signin.tailscale.newDevices = "none";
		form.signin.tailscale.idleMinutes = null;
		form.signin.lan.maxHours = 24;
		form.levels.docker.tailscale = "full";
		form.extraLan = ["10.9.0.0/16"];
		const lines = changesOf(draft(), form);
		expect(lines).toContain(
			`May sign in from Internet: ${PRESET.signin.internet.allowed ? "on" : "off"} → ${PRESET.signin.internet.allowed ? "off" : "on"}`,
		);
		expect(lines.some((l) => l.startsWith("New browsers on Tailscale:"))).toBe(
			true,
		);
		expect(lines.some((l) => l.includes("stays open"))).toBe(true);
		expect(lines.some((l) => l.includes("→ 24 h"))).toBe(true);
		expect(lines).toContain(
			`Docker from Tailscale: ${
				{ hidden: "Hidden", view: "View only", full: "Full" }[
					PRESET.levels.docker.tailscale
				]
			} → Full`,
		);
		expect(lines).toContain("Extra LAN range added: 10.9.0.0/16");
	});

	it("names a removed range", () => {
		const was = draft();
		was.extraLan = ["10.9.0.0/16"];
		expect(changesOf(was, draft())).toEqual([
			"Extra LAN range removed: 10.9.0.0/16",
		]);
	});
});

describe("warningsOf", () => {
	it("warns when a network may sign in but takes no new devices", () => {
		const form = draft();
		form.signin.internet.allowed = true;
		form.signin.internet.newDevices = "none";
		const lines = warningsOf(form);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("Internet is on");
		expect(lines[0]).toContain("new devices are not allowed");
	});

	it("says nothing for a network that is off, or that takes new devices", () => {
		const form = draft();
		form.signin.internet.allowed = false;
		form.signin.internet.newDevices = "none";
		form.signin.tailscale.allowed = true;
		form.signin.tailscale.newDevices = "cli";
		expect(warningsOf(form)).toEqual([]);
	});
});
