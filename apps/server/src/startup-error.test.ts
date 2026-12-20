import { describe, expect, test } from "vitest";
import { folderFailureText } from "./startup-error.js";

const errno = (code: string, syscall: string, path: string) =>
	Object.assign(new Error(`${code}: ${syscall} '${path}'`), {
		code,
		syscall,
		path,
	});

describe("folderFailureText", () => {
	test("names the folder that could not be created", () => {
		const text = folderFailureText(
			errno("EACCES", "mkdir", "/var/lib/neo/stacks"),
		);
		expect(text).toContain("could not create the folder /var/lib/neo/stacks");
		expect(text).toContain("EACCES");
	});

	test("names a path that could not be used otherwise", () => {
		expect(
			folderFailureText(errno("EPERM", "open", "/var/lib/neo/neo.db")),
		).toContain("could not use /var/lib/neo/neo.db");
	});

	test("names the setting without a development hint", () => {
		const text = folderFailureText(
			errno("EACCES", "mkdir", "/var/lib/neo/stacks"),
		);
		expect(text).toContain("NEO_*_DIR");
		expect(text).toContain("while starting");
		expect(text).not.toContain("pnpm dev");
	});

	test("says nothing once the server is listening", () => {
		expect(
			folderFailureText(errno("ENOENT", "open", "/var/lib/neo/x"), true),
		).toBeUndefined();
	});

	test("says nothing about other errors", () => {
		expect(folderFailureText(new Error("boom"))).toBeUndefined();
		expect(folderFailureText(errno("EEXIST", "mkdir", "/x"))).toBeUndefined();
		expect(folderFailureText(null)).toBeUndefined();
	});
});
