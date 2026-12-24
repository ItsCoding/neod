import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { FIXED } from "../../apps/server/src/helper/limits.js";

// Where neo-helper keeps the UEFI and TPM files a step removes or replaces: without the folder, or with a unit that does not name it,
// every such step stops.

const read = (file: string) =>
	readFileSync(join(import.meta.dirname, "../../install", file), "utf8");

describe("the folder of the kept UEFI and TPM files", () => {
	const dir = "/var/lib/libvirt/neo-firmware";

	test("stage 65 makes it for root alone, before the helper runs, and the helper may write it", () => {
		expect(FIXED.keptFirmwareDir).toBe(dir);
		expect(read("stages/65-virtualization.sh")).toContain(
			`make_firmware_dir ${dir} 0700 root`,
		);
		const rw = /^ReadWritePaths=(.*)$/m.exec(read("units/neo-helper.service"));
		expect(rw?.[1]?.split(" ")).toContain(`-${dir}`);
	});

	test("verify checks it, and the uninstaller says it stays", () => {
		expect(read("verify.sh")).toContain(`mode_is ${dir} 700 root:root`);
		expect(read("uninstall.sh")).toContain(dir);
		// TPM keys are in it: nothing removes it with the rest of neod
		expect(read("uninstall.sh")).not.toMatch(/rm [^\n]*neo-firmware/);
	});
});
