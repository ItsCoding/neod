import { describe, expect, test } from "vitest";
import { openAfterRename } from "./address";

const open = {
	byName: ["http://neo-host:8080", "https://neo-host.example-tailnet.ts.net"],
	kept: ["https://panel.example.com"],
	byAddress: "http://192.168.1.10:8080",
	locked: false,
};

describe("where neod opens after a rename", () => {
	test("puts the new name where the old one was, and lists what stays as it is", () => {
		expect(openAfterRename(open, "attic", "http://192.168.1.10:8080")).toEqual({
			addresses: [
				"http://attic:8080",
				"https://attic.example-tailnet.ts.net",
				"https://panel.example.com",
				"http://192.168.1.10:8080",
			],
			meanwhile: null,
		});
	});

	test("says that the address with the old name works for a while", () => {
		expect(
			openAfterRename(open, "attic", "http://neo-host:8080").meanwhile,
		).toBe("http://neo-host:8080");
	});

	test("says nothing of a while where the address in use already holds the new name", () => {
		// a rename that stopped after the server took the name, then was finished from the new address
		expect(
			openAfterRename(
				{ ...open, byName: ["http://attic:8080"] },
				"attic",
				"http://attic:8080",
			).meanwhile,
		).toBeNull();
	});

	test("always lists the address that is in use", () => {
		expect(
			openAfterRename(
				{ byName: [], kept: [], byAddress: null, locked: true },
				"attic",
				"https://panel.example.com",
			),
		).toEqual({ addresses: ["https://panel.example.com"], meanwhile: null });
	});

	test("replaces whatever first label an address has, and lists nothing twice", () => {
		expect(
			openAfterRename(
				{
					// the name neod runs under, and the one the server already has
					byName: ["http://neo-host.lan:8080", "http://attic.lan:8080"],
					kept: [],
					byAddress: null,
					locked: false,
				},
				"attic",
				"http://neo-host.lan:8080",
			).addresses,
		).toEqual(["http://attic.lan:8080"]);
	});
});
