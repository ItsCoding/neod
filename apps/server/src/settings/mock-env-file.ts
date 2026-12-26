import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A made-up secret of the mock host's file: no screen and no answer may show it. */
export const MOCK_ENV_SECRET = "mock-token-that-stays-on-the-server";

// The keys the installer writes that a mock server can run with. Its many test settings are no lines of a real file.
const WRITTEN = [
	"NEO_HOST",
	"NEO_ROLE",
	"NEO_DB",
	"NEO_PORT",
	"NEO_BIND",
	"NEO_ORIGINS",
	"NEO_FEATURES",
	"NEO_LOGIN_USER",
];

/** Where the file goes: beside the mock database, in the folder that whoever made it removes. */
export function mockEnvFilePath(dbPath: string): string {
	return dbPath === ":memory:"
		? join(tmpdir(), `neo-mock-env-${process.pid}.env`)
		: join(dirname(dbPath), "mock-neo.env");
}

/**
 * The `neo.env` of the mock host (dev, e2e), which has none: what the server runs with, and one line that is hidden.
 * Returns the path.
 */
export function writeMockEnvFile(
	path: string,
	running: Readonly<Record<string, string | undefined>>,
): string {
	const lines = WRITTEN.filter((key) => running[key] !== undefined).map(
		(key) => `${key}="${running[key]}"`,
	);
	writeFileSync(
		path,
		[
			"# neod on the mock host",
			...lines,
			`NEO_EXAMPLE_TOKEN=${MOCK_ENV_SECRET}`,
			"",
		].join("\n"),
		{ mode: 0o600 },
	);
	return path;
}
