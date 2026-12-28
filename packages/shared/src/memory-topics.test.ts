import { describe, expect, test } from "vitest";
import { topicKey, topicName } from "./memory-topics.js";

describe("the name of a topic", () => {
	test("is a few plain words, on one line", () => {
		expect(topicName("  Backups ")).toBe("Backups");
		expect(topicName("Release\n builds")).toBe("Release builds");
		expect(topicName("Node.js")).toBe("Node.js");
		expect(topicName("C++ & C#")).toBe("C++ & C#");
	});

	test.each([
		["nothing", ""],
		["one letter", "a"],
		["digits only", "2026"],
		["four words", "how we do releases"],
		["too long", "a".repeat(33)],
		["a path", "src/server"],
		["an address of a page", "https://example.com"],
		["a host", "neo-host.local"],
		["a domain", "example.com"],
		["a network address", "192.168.1.20"],
		["a mail address", "user@example.com"],
		["markup", "<b>bold</b>"],
		["a secret", `ghp_${"a1B2".repeat(9)}`],
		["not text", 7],
	])("is not %s", (_, value) => {
		expect(topicName(value)).toBeNull();
	});

	test("is known again in the plural, in capitals and with dashes", () => {
		expect(topicKey("Backups")).toBe(topicKey("backup"));
		expect(topicKey("Release-builds")).toBe(topicKey("release build"));
		expect(topicKey("Libraries")).toBe(topicKey("library"));
		expect(topicKey("Address")).not.toBe(topicKey("Addres"));
		expect(topicKey("Backups")).not.toBe(topicKey("Builds"));
	});
});
