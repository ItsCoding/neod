import { describe, expect, it } from "vitest";
import { isUnencryptedRemote, reconnectHint } from "./connection";

const at = (protocol: string, hostname: string) => ({ protocol, hostname });

describe("isUnencryptedRemote", () => {
	it("is true for plain HTTP to a LAN address", () => {
		expect(isUnencryptedRemote(at("http:", "10.0.0.2"))).toBe(true);
	});

	it("is true for plain HTTP to a non-loopback name", () => {
		expect(isUnencryptedRemote(at("http:", "neo-host.local"))).toBe(true);
	});

	it("is false for plain HTTP on loopback", () => {
		expect(isUnencryptedRemote(at("http:", "localhost"))).toBe(false);
		expect(isUnencryptedRemote(at("http:", "127.0.0.1"))).toBe(false);
		expect(isUnencryptedRemote(at("http:", "[::1]"))).toBe(false);
	});

	it("is false for HTTPS anywhere", () => {
		expect(isUnencryptedRemote(at("https:", "neo.lab.example.net"))).toBe(
			false,
		);
	});
});

describe("reconnectHint", () => {
	it("explains the restart on an HTTPS page and says nothing on plain HTTP", () => {
		expect(reconnectHint({ protocol: "https:" })).toContain(
			"restarts on its HTTPS address",
		);
		expect(reconnectHint({ protocol: "http:" })).toBeNull();
	});
});
