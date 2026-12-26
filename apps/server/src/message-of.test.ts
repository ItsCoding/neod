import { describe, expect, test } from "vitest";
import { messageOf } from "./message-of.js";

describe("messageOf", () => {
	test("is the message of an error, and the text of anything else", () => {
		expect(messageOf(new TypeError("no such file"))).toBe("no such file");
		expect(messageOf("refused")).toBe("refused");
		expect(messageOf(undefined)).toBe("undefined");
	});
});
