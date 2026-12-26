import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { envFileView, parseEnvFile, readEnvFile } from "./env-file.js";
import {
	MOCK_ENV_SECRET,
	mockEnvFilePath,
	writeMockEnvFile,
} from "./mock-env-file.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const file = (text: string) => {
	const dir = mkdtempSync(join(tmpdir(), "neo-envfile-"));
	dirs.push(dir);
	const path = join(dir, "neo.env");
	writeFileSync(path, text);
	return path;
};

/** Made-up values that must reach no browser, wherever they stand in the file. */
const BEFORE = "made-up-secret-before";
const AFTER = "made-up-secret-after";

const rowOf = (
	view: ReturnType<typeof envFileView>,
	key: string,
): Record<string, unknown> | undefined =>
	view.rows.find((row) => row.key === key);

/** No made-up secret anywhere in the whole answer. */
const expectNoSecret = (view: unknown) => {
	const answer = JSON.stringify(view);
	for (const secret of [BEFORE, AFTER, MOCK_ENV_SECRET])
		expect(answer).not.toContain(secret);
};

describe("parseEnvFile", () => {
	test("reads plain and quoted values, comments, blanks, CRLF, the last of a repeat", () => {
		const parsed = parseEnvFile(
			[
				"# a comment",
				"; another",
				"",
				"  NEO_HOST = real  ",
				'NEO_BIND="127.0.0.1"',
				"NEO_ROLE='worker'",
				"NEO_PORT=8080",
				"NEO_PORT=9090\r",
				"NEO_BRIDGE=",
				"just words",
				"export NEO_DB=/x",
				"",
			].join("\n"),
		);
		expect(parsed).toEqual({
			entries: [
				{ key: "NEO_HOST", value: "real" },
				{ key: "NEO_BIND", value: "127.0.0.1" },
				{ key: "NEO_ROLE", value: "worker" },
				{ key: "NEO_PORT", value: "9090" },
				{ key: "NEO_BRIDGE", value: "" },
			],
			others: 2,
			lostAt: null,
		});
	});

	test("gives no value for a quote or a backslash inside one, and goes on", () => {
		for (const value of ["it's", 'a"', "a\\b"]) {
			const parsed = parseEnvFile(`NEO_HOST=${value}\nNEO_PORT=8080\n`);
			expect(parsed.entries).toEqual([
				{ key: "NEO_HOST", value: null },
				{ key: "NEO_PORT", value: "8080" },
			]);
			expect(parsed.lostAt).toBeNull();
		}
	});

	test("stops at a line whose end it cannot tell, and says which", () => {
		for (const line of [
			'NEO_HOST="open',
			"NEO_HOST='open",
			'NEO_HOST="a" "b',
			'NEO_HOST="a\\"b"',
			"NEO_HOST=a \\",
			"# a comment that goes on \\",
			"NEO_HOST=a\rb",
			"# a\rb",
			"NEO_HOST=a\u0000b",
			"NEO_HOST=a\u001bb",
		]) {
			const parsed = parseEnvFile(
				`NEO_PORT=8080\n${line}\nNEO_BIND=127.0.0.1\n`,
			);
			expect(parsed.lostAt, JSON.stringify(line)).toBe(2);
			expect(
				parsed.entries.map((e) => e.key),
				JSON.stringify(line),
			).not.toContain("NEO_BIND");
		}
		// a bare CR at the very end is no CRLF
		expect(parseEnvFile("NEO_PORT=8080\r").lostAt).toBe(1);
		expect(parseEnvFile("NEO_PORT=8080\r\n").lostAt).toBeNull();
	});
});

describe("envFileView", () => {
	test("shows the values of the keys that are known to be harmless, and of no other", () => {
		const view = envFileView(
			[
				`DB_PASSWORD=${BEFORE}`,
				"NEO_PORT=8080",
				`NEO_EXAMPLE_TOKEN=${AFTER}`,
				`SOMETHING_NEW=${AFTER}`,
			].join("\n"),
			{ DB_PASSWORD: BEFORE, NEO_PORT: "8080" },
		);
		expect(view.rows.map((r) => [r.key, r.saved, r.hidden])).toEqual([
			["DB_PASSWORD", null, true],
			["NEO_PORT", "8080", false],
			["NEO_EXAMPLE_TOKEN", null, true],
			["SOMETHING_NEW", null, true],
		]);
		expectNoSecret(view);
	});

	test("shows the plain forms the installer writes", () => {
		const text = [
			"NEO_HOST=real",
			"NEO_ROLE=worker",
			"NEO_DB=/var/lib/neo/neo.db",
			"NEO_PORT=8080",
			"NEO_BIND=0.0.0.0",
			"NEO_ORIGINS=http://neo-host:8080,https://neo.example.com,http://[::1]:8080",
			"NEO_FEATURES=home,machines,machines.iso-url",
			"NEO_FEATURES_OFFERED=home,terminal",
			"NEO_WEB_DIST=/opt/neo/current/web",
			"NEO_BRIDGE=br0",
			"NEO_VM_ACCEL=tcg",
			"NEO_DOCKER=1",
			"NEO_DOCKER_POOL=172.20.0.0/14",
			"NEO_DOCKER_PROXY_SUBNET=172.30.0.0/16",
			"NEO_DOCKER_LAN_SUBNET=172.29.0.0/16",
			"NEO_LAN_IP=192.168.1.10",
			"NEO_LOGIN_USER=user",
			"NEO_NETFLOWS=off",
			"NEO_COOKIE_SECURE=auto",
			"NEO_GATEWAY_ISSUER=acme",
			"NEO_GATEWAY_ACME_CA=staging",
			"NEO_TPM_LIVE_SNAPSHOTS=0",
			"NEO_FILES_MAX_UPLOAD_BYTES=1073741824",
			`NEO_RESTIC_IMAGE=restic/restic@sha256:${"0a".repeat(32)}`,
		].join("\n");
		const view = envFileView(
			text,
			{},
			{ hosts: ["neo-host"], users: ["user"] },
		);
		expect(
			view.rows.filter((r) => r.hidden || r.unreadable).map((r) => r.key),
		).toEqual([]);
		expect(view.rows).toHaveLength(24);
	});

	test("sends no value of a harmless key that is not the plain form of that key", () => {
		for (const [key, value] of [
			["NEO_PORT", AFTER],
			["NEO_PORT", "8080 extra"],
			["NEO_HOST", AFTER],
			["NEO_ORIGINS", `http://user:${AFTER}@neo-host:8080`],
			["NEO_ORIGINS", `https://user:${AFTER}/ss@neo-host`],
			["NEO_ORIGINS", `user:${AFTER}@neo-host`],
			["NEO_ORIGINS", `https://neo-host/#token=${AFTER}`],
			["NEO_ORIGINS", `https://neo-host/?key=${AFTER}`],
			["NEO_ORIGINS", `https://${AFTER}@neo-host`],
			["NEO_GATEWAY_ACME_CA", `https://ca.example.com/dir?key=${AFTER}`],
			["NEO_FEATURES", `home,${AFTER}`],
			["NEO_DB", `/var/lib/neo/x#token=${AFTER}`],
			["NEO_LOGIN_USER", `user:${AFTER}`],
			["NEO_BIND", `${AFTER}@neo-host`],
		] as const) {
			const view = envFileView(`${key}=${value}\n`, { [key]: value });
			expect(rowOf(view, key), `${key}=${value}`).toMatchObject({
				saved: null,
				running: null,
				unreadable: true,
			});
			expectNoSecret(view);
		}
	});

	test("holds the running value to the same forms, also where the file is in order", () => {
		for (const running of [
			// a server started while a quote was open, or a line was continued
			`real\nAPI_TOKEN=${AFTER}`,
			`real\rAPI_TOKEN=${AFTER}`,
			`real API_TOKEN=${AFTER}`,
			`http://user:${AFTER}@neo-host`,
		]) {
			const view = envFileView("NEO_HOST=real\n", { NEO_HOST: running });
			expect(rowOf(view, "NEO_HOST")).toEqual({
				key: "NEO_HOST",
				saved: "real",
				running: null,
				hidden: false,
				unreadable: false,
				runningUnreadable: true,
				differs: true,
			});
			expectNoSecret(view);
		}
	});

	test("sends nothing that a line it cannot follow may have taken in", () => {
		for (const text of [
			`NEO_PORT=8080\rDB_PASSWORD=${AFTER}\n`,
			`NEO_PORT="8080\nDB_PASSWORD=${AFTER}\n`,
			`NEO_PORT=8080 \\\nDB_PASSWORD=${AFTER}\n`,
			`NEO_HOST=a"\nMY_SECRET="one\nNEO_PORT=${AFTER}\ntwo"\n`,
			`NEO_HOST=it's\nMY_SECRET='one\nNEO_PORT=${AFTER}\ntwo'\n`,
			`# note \\\nDB_PASSWORD=${AFTER}\n`,
			`MY_SECRET="${BEFORE}\nNEO_PORT=${AFTER}\n"\nNEO_BIND=${AFTER}\n`,
			`NEO_PORT=8080\r\nDB_PASSWORD="${BEFORE}"x"\r\nNEO_ORIGINS=http://${AFTER}\r\n`,
		]) {
			const view = envFileView(`DB_PASSWORD=${BEFORE}\n${text}`, {});
			expect(view.lostAt, JSON.stringify(text)).not.toBeNull();
			expectNoSecret(view);
		}
	});

	test("gives no value of the file once a line cannot be followed: any key may be set again after it", () => {
		const view = envFileView(
			'NEO_PORT=1\nDB_PASSWORD=x\nNEO_HOST="open\nstill"\nNEO_PORT=2\n',
			{ NEO_PORT: "2", DB_PASSWORD: "y" },
		);
		expect(view.lostAt).toBe(3);
		expect(view.rows.map((r) => r.key)).toEqual([
			"NEO_PORT",
			"DB_PASSWORD",
			"NEO_HOST",
		]);
		for (const row of view.rows)
			expect(row).toMatchObject({
				saved: null,
				running: null,
				hidden: false,
				unreadable: true,
				runningUnreadable: false,
				differs: false,
			});
	});

	test("refuses a line too long to be a setting, and is quick about any line", () => {
		for (const filler of [" ", "\\", "a"]) {
			const long = `NEO_PORT=8080${filler.repeat(64 * 1024)}x`;
			const started = performance.now();
			const view = envFileView(`NEO_HOST=real\n${long}\n`, {});
			expect(performance.now() - started).toBeLessThan(1000);
			expect(view.lostAt).toBe(2);
			expect(view.rows.map((r) => r.key)).toEqual(["NEO_HOST"]);
		}
		// a long list of features is still a line
		expect(
			envFileView(`NEO_FEATURES=${"home,".repeat(500)}home\n`, {}).lostAt,
		).toBeNull();
	});

	test("shows a running value of free text only where it is the file's: it may be joined from more lines", () => {
		for (const [key, saved, running] of [
			[
				"NEO_ORIGINS",
				"https://neo.example.com",
				`https://neo.example.com${AFTER}`,
			],
			["NEO_WEB_DIST", "/opt/neo/current/web", `/opt/neo/${AFTER}/web`],
			["NEO_DB", "/var/lib/neo/neo.db", `/var/lib/neo/${AFTER}.db`],
			["NEO_RESTIC_IMAGE", "restic/restic:1", `restic/restic:1${AFTER}`],
		] as const) {
			const view = envFileView(`${key}=${saved}\n`, { [key]: running });
			expect(rowOf(view, key), key).toMatchObject({
				saved,
				running: null,
				runningUnreadable: true,
				differs: true,
			});
			expectNoSecret(view);
			const same = envFileView(`${key}=${saved}\n`, { [key]: saved });
			expect(rowOf(same, key), key).toMatchObject({ running: saved });
		}
	});

	test("shows a name only where this server knows it as one", () => {
		const known = { hosts: ["neo-host"], users: ["user"] };
		const shown = envFileView(
			"NEO_ORIGINS=http://NEO-HOST:8080,http://localhost:3000\nNEO_LOGIN_USER=user\n",
			{},
			known,
		);
		expect(shown.rows.map((r) => r.unreadable)).toEqual([false, false]);
		for (const [key, value] of [
			["NEO_ORIGINS", `https://${AFTER}:12345`],
			["NEO_ORIGINS", "https://neo-host:123456"],
			["NEO_LOGIN_USER", AFTER],
			["NEO_BIND", AFTER],
			["NEO_DB", `/${AFTER}`],
			["NEO_WEB_DIST", `/${AFTER}`],
			["NEO_BRIDGE", "enigma"],
			["NEO_PORT", "123456"],
			["NEO_RESTIC_IMAGE", `admin:${AFTER}`],
			["NEO_RESTIC_IMAGE", AFTER],
		] as const) {
			const view = envFileView(`${key}=${value}\n`, {}, known);
			expect(rowOf(view, key), `${key}=${value}`).toMatchObject({
				saved: null,
				unreadable: true,
			});
			expectNoSecret(view);
		}
	});

	test("shows an image written as registry/name with a tag or a digest", () => {
		for (const image of [
			`restic/restic@sha256:${"0a".repeat(32)}`,
			"restic/restic:0.18.1",
			"registry.example.com:5000/tools/restic:latest",
			`restic@sha256:${"0a".repeat(32)}`,
		]) {
			const view = envFileView(`NEO_RESTIC_IMAGE=${image}\n`, {});
			expect(rowOf(view, "NEO_RESTIC_IMAGE"), image).toMatchObject({
				saved: image,
			});
		}
	});

	test("says when the running value is not the saved one", () => {
		const view = envFileView("NEO_PORT=9090\nNEO_BIND=127.0.0.1\n", {
			NEO_PORT: "8080",
			NEO_BIND: "127.0.0.1",
		});
		expect(view.rows.map((r) => [r.key, r.running, r.differs])).toEqual([
			["NEO_PORT", "8080", true],
			["NEO_BIND", "127.0.0.1", false],
		]);
	});
});

describe("readEnvFile", () => {
	test("reads the file", async () => {
		const view = await readEnvFile(file("NEO_PORT=8080\n"), {
			NEO_PORT: "8080",
		});
		expect(view.rows).toHaveLength(1);
	});

	test("says why it cannot, without a word of the file", async () => {
		await expect(readEnvFile("/nonexistent/neo.env", {})).rejects.toThrow(
			"There is no neo.env file on this server.",
		);
		await expect(
			readEnvFile(file(`A_B=${AFTER}\n`.repeat(20_000)), {}),
		).rejects.toThrow("neo.env is too large to show.");
		await expect(readEnvFile(tmpdir(), {})).rejects.toThrow(
			"neod cannot read neo.env.",
		);
	});
});

describe("the mock host's file", () => {
	test("lives beside the mock database, so it goes when that folder goes", () => {
		expect(mockEnvFilePath("/tmp/neo-e2e-x/neo.db")).toBe(
			"/tmp/neo-e2e-x/mock-neo.env",
		);
		// a database in memory has no folder of its own
		expect(mockEnvFilePath(":memory:")).toBe(
			join(tmpdir(), `neo-mock-env-${process.pid}.env`),
		);
	});

	test("holds what the mock server runs with, and one line that has to stay hidden", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-envfile-"));
		dirs.push(dir);
		const running = {
			NEO_HOST: "mock",
			NEO_ORIGINS: "http://localhost:3000",
			// a test setting and another program's: no line of a real file
			NEO_JOBS_DIR: "/tmp/jobs",
			PATH: "/usr/bin",
			NEO_DB: "/tmp/a/neo.db",
		};
		const view = await readEnvFile(
			writeMockEnvFile(join(dir, "neo.env"), running),
			running,
		);
		expect(
			view.rows.map((r) => [r.key, r.hidden, r.unreadable, r.differs]),
		).toEqual([
			["NEO_HOST", false, false, false],
			["NEO_DB", false, false, false],
			["NEO_ORIGINS", false, false, false],
			["NEO_EXAMPLE_TOKEN", true, false, false],
		]);
		expect(view.others).toBe(0);
		expectNoSecret(view);
	});
});
