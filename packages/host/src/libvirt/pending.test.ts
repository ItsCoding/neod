import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { pendingFields } from "./pending.js";
import { editDomain } from "./xml/edit.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

const LIVE = fixture("dumpxml-linux-uefi.xml");

describe("pendingFields", () => {
	test("identical definitions have nothing pending", () => {
		expect(pendingFields(LIVE, LIVE)).toEqual([]);
	});

	test("live against inactive fixtures: vcpus and boot order", () => {
		const inactive = editDomain(
			LIVE.replace(
				"<vcpu placement='static'>2</vcpu>",
				"<vcpu placement='static'>4</vcpu>",
			),
			(d) => d.setBootOrder(["disk", "cdrom"]),
		);
		expect(pendingFields(LIVE, inactive)).toEqual(["vcpus", "bootOrder"]);
	});

	test("each field is found on its own", () => {
		const one = (xml: string) => pendingFields(LIVE, xml);
		expect(
			one(
				LIVE.replace(
					"<memory unit='KiB'>1048576</memory>",
					"<memory unit='KiB'>2097152</memory>",
				),
			),
		).toEqual(["maxMemory"]);
		expect(one(editDomain(LIVE, (d) => d.setKeymap("fr")))).toEqual(["keymap"]);
		expect(one(editDomain(LIVE, (d) => d.setVideo("vga")))).toEqual(["video"]);
		expect(
			one(
				editDomain(LIVE, (d) =>
					d.setNic("52:54:00:aa:bb:01", { kind: "bridge", bridge: "br0" }),
				),
			),
		).toEqual(["network"]);
	});

	test("the memory a guest balloons to is not a pending change", () => {
		const inactive = LIVE.replace(
			"<currentMemory unit='KiB'>524288</currentMemory>",
			"<currentMemory unit='KiB'>786432</currentMemory>",
		);
		expect(pendingFields(LIVE, inactive)).toEqual([]);
	});

	test("Secure Boot is pending when the saved firmware differs", () => {
		const win = fixture("dumpxml-win11-tpm.xml");
		const plain = editDomain(win, (d) => d.setLoader("x86_64", false));
		expect(pendingFields(win, plain)).toEqual(["secureBoot"]);
	});

	test("the address of an adapter is compared case-insensitively", () => {
		expect(
			pendingFields(
				LIVE,
				LIVE.replace("52:54:00:aa:bb:01", "52:54:00:AA:BB:01"),
			),
		).toEqual([]);
	});
});

describe("pendingFields clipboard", () => {
	test("the clipboard channel differing between live and saved is pending, both ways", () => {
		const withChannel = editDomain(LIVE, (d) => d.setClipboard(true));
		expect(pendingFields(LIVE, withChannel)).toEqual(["clipboard"]);
		expect(pendingFields(withChannel, LIVE)).toEqual(["clipboard"]);
		expect(pendingFields(withChannel, withChannel)).toEqual([]);
	});
});
