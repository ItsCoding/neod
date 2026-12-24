import { DriveKey } from "@neo/shared";
import { expect, test } from "vitest";
import { driveKey } from "./contract.js";

test("a drive's key is 16 hex digits of box and drive id, without the serial number in it", () => {
	const key = driveKey("local", "ata-Example_SERIAL123");
	expect(DriveKey.parse(key)).toBe(key);
	expect(key).not.toContain("SERIAL");
	expect(driveKey("local", "ata-Example_SERIAL123")).toBe(key);
	expect(driveKey("box-0123abcd", "ata-Example_SERIAL123")).not.toBe(key);
});
