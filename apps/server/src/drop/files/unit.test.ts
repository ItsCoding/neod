import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { FILES_UNIT, runPaths } from "./target.js";

// The unit is what makes the process confined; these tests keep its directives, the paths neo uses and the process's own
// settings in line. (The order in which systemd applies them was checked on systemd 257, see the D2 report.)

const unitPath = fileURLToPath(
	new URL(
		"../../../../../install/units/neo-drop-files.service",
		import.meta.url,
	),
);
const unit = readFileSync(unitPath, "utf8");
const lines = unit
	.split("\n")
	.filter((l) => l.trim() !== "" && !l.startsWith("#"));
const value = (key: string) =>
	lines.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
const all = (key: string) =>
	lines
		.filter((l) => l.startsWith(`${key}=`))
		.map((l) => l.slice(key.length + 1));

describe("neo-drop-files.service", () => {
	test("is the unit neod restarts", () => {
		expect(FILES_UNIT).toBe("neo-drop-files.service");
	});

	test("runs the compiled entry as user neod with no capabilities", () => {
		expect(value("User")).toBe("neo");
		expect(value("ExecStart")).toBe(
			"/opt/neo/node/bin/node /opt/neo/current/app/dist/drop/files/main.js",
		);
		expect(
			existsSync(fileURLToPath(new URL("./main.ts", import.meta.url))),
		).toBe(true);
		expect(value("CapabilityBoundingSet")).toBe("");
		expect(value("NoNewPrivileges")).toBe("yes");
	});

	test("binds exactly the two trees, the socket folder and the read-only id folder, from neod's links", () => {
		const paths = runPaths("/run/neo-drop");
		expect(value("BindPaths")?.split(" ")).toEqual([
			`${paths.rootLink}:/drop/root`,
			`${paths.stagingLink}:/drop/staging`,
			`${paths.socketDir}:/drop/sock`,
		]);
		expect(value("BindReadOnlyPaths")).toBe(`${paths.idDir}:/drop/id`);
		expect(value("ReadWritePaths")?.split(" ")).toEqual([
			"/drop/root",
			"/drop/staging",
			"/drop/sock",
		]);
		expect(value("ProtectSystem")).toBe("strict");
	});

	test("hides every folder that holds data, and all of /run (neod's runtime folder and the sockets of the groups the user is in), read-only", () => {
		expect(value("TemporaryFileSystem")?.split(" ")).toEqual([
			"/dev/shm:ro",
			"/run:ro",
			"/var/lib:ro",
			"/var/log:ro",
			"/var/cache:ro",
			"/var/spool:ro",
			"/var/backups:ro",
			"/var/mail:ro",
			"/srv:ro",
			"/mnt:ro",
			"/media:ro",
			"/home:ro",
			"/root:ro",
		]);
		expect(value("InaccessiblePaths")).toContain("/etc/neo");
	});

	// Review-5, C-2: the process has the uid of neo, so without its own PID namespace /proc/<neo pid>/root (and environ, mem,
	// signals) reached everything neo can. Checked on systemd 257: kill(neo pid) fails with ESRCH, /proc has only the process itself.
	test("has its own PID namespace, IPC namespace and keyring, and a /proc with pids only", () => {
		expect(value("PrivatePIDs")).toBe("yes");
		expect(value("ProcSubset")).toBe("pid");
		expect(value("ProtectProc")).toBe("invisible");
		expect(value("PrivateIPC")).toBe("yes");
		expect(value("KeyringMode")).toBe("private");
	});

	test("has no network, only unix sockets, a small memory limit and a syscall filter", () => {
		expect(value("PrivateNetwork")).toBe("yes");
		expect(value("RestrictAddressFamilies")).toBe("AF_UNIX");
		expect(value("MemoryMax")).toBe("512M");
		expect(all("SystemCallFilter")).toContain("@system-service");
		for (const key of [
			"PrivateTmp",
			"PrivateDevices",
			"ProtectHome",
			"ProtectKernelTunables",
		]) {
			expect(value(key)).toBe("yes");
		}
	});

	test("is tried again without a start limit (neod's restart must never be refused)", () => {
		expect(value("Restart")).toBe("on-failure");
		expect(value("StartLimitIntervalSec")).toBe("0");
	});

	test("the paths in its environment are the ones the process reads", () => {
		const env = value("Environment") ?? "";
		const main = readFileSync(
			fileURLToPath(new URL("./main.ts", import.meta.url)),
			"utf8",
		);
		for (const pair of env.split(" ")) {
			const [name, path] = pair.split("=");
			expect(main).toContain(`process.env.${name}`);
			expect(main).toContain(`"${path}"`);
		}
	});

	test("the sockets agree: the unit's folder and the client's socket", () => {
		expect(runPaths("/run/neo-drop").socket).toBe(
			"/run/neo-drop/files/files.sock",
		);
		expect(value("Environment")).toContain(
			"NEO_DROP_FILES_SOCKET=/drop/sock/files.sock",
		);
	});
});
