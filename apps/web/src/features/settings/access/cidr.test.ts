import { describe, expect, it } from "vitest";
import { isNetworkRange } from "./cidr";

describe("isNetworkRange", () => {
	it.each([
		"10.9.0.0/16",
		"192.168.0.0/24",
		"0.0.0.0/0",
		"fd00::/64",
		"fe80::1/128",
	])("takes %s", (text) => expect(isNetworkRange(text)).toBe(true));

	it.each([
		"",
		"banana",
		"10.9.0.0",
		"10.9.0/16",
		"10.9.0.256/16",
		"10.9.0.0/33",
		"fd00::/129",
		"fd00::1::2/64",
		"10.9.0.0/",
	])("refuses %j", (text) => expect(isNetworkRange(text)).toBe(false));
});
