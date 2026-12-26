import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RunScriptOptions } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import { apiToken, memoryDevice } from "../db/schema.js";
import { createDevices, type Devices } from "./devices.js";
import {
	createMemoryMachines,
	MEMORY_SETTINGS_SCRIPT,
	type MemoryMachines,
} from "./machines.js";
import { makeStorage, type StorageHarness } from "./test-support.js";

const ORIGIN = "https://neo.lab.example.com";

let h: StorageHarness;
let tokens: TokenService;
let devices: Devices;
let machines: MemoryMachines;
let calls: RunScriptOptions[];
let said: string | Error;

beforeEach(async () => {
	h = await makeStorage();
	tokens = createTokenService(h.db, h.clock);
	devices = createDevices({ db: h.db, tokens, clock: h.clock });
	machines = createMemoryMachines({
		db: h.db,
		clock: h.clock,
		devices,
		hostname: () => "neo-host",
	});
	calls = [];
	said = "neo-cv:ok\n";
});
afterEach(async () => {
	await h.cleanup();
});

const connect = (target: string, origin: string | null = ORIGIN) =>
	machines.connect(
		{
			target,
			label: target === "host" ? "This host" : target,
			driverTarget: target === "host" ? undefined : target,
			run: async (options) => {
				calls.push(options);
				if (said instanceof Error) throw said;
				return { code: 0, stdout: said, stderr: "" };
			},
		},
		origin ?? undefined,
	);

const given = (call = calls.length - 1) =>
	JSON.parse(calls[call]?.stdin ?? "") as {
		memory_url: string;
		memory_token: string;
	};
const computers = () => h.db.select().from(memoryDevice).all();
const live = (token: string) => {
	const row = tokens.authenticate(token);
	return row ? devices.of(row.id)?.name : undefined;
};

describe("a machine neod manages", () => {
	test("gets the address and a token of its own, on standard input only", async () => {
		expect(await connect("host")).toBe("configured");
		expect(await connect("dev-vm")).toBe("configured");
		expect(calls[0]).toMatchObject({ script: MEMORY_SETTINGS_SCRIPT });
		expect(calls[0]?.target).toBeUndefined();
		expect(calls[1]?.target).toBe("dev-vm");
		expect(given(0).memory_url).toBe(ORIGIN);
		expect(live(given(0).memory_token)).toBe("neo-host");
		expect(live(given(1).memory_token)).toBe("dev-vm");
		expect(given(0).memory_token).not.toBe(given(1).memory_token);
		expect(calls[0]?.script).not.toContain(given(0).memory_token);
	});

	test("installed again, it is the same computer with a new token", async () => {
		await connect("dev-vm");
		const first = given().memory_token;
		expect(await connect("dev-vm")).toBe("configured");
		expect(computers()).toHaveLength(1);
		expect(live(first)).toBeUndefined();
		expect(live(given().memory_token)).toBe("dev-vm");
		devices.sync();
		expect(live(given().memory_token)).toBe("dev-vm");
	});

	test("removed in the app, it loses its token; installed again it is a new computer", async () => {
		await connect("dev-vm");
		const first = given().memory_token;
		machines.forget("dev-vm");
		expect(live(first)).toBeUndefined();
		expect(tokens.authenticate(first)).toBeNull();
		expect(computers()[0]?.revokedAt).not.toBeNull();
		machines.forget("dev-vm");
		machines.forget("never");
		await connect("dev-vm");
		expect(computers()).toHaveLength(2);
		expect(live(given().memory_token)).toBe("dev-vm");
	});

	test("access taken away in the Memory app comes back only with a new install", async () => {
		await connect("dev-vm");
		devices.remove(computers()[0]?.id ?? "");
		await connect("dev-vm");
		expect(computers()).toHaveLength(2);
		expect(live(given().memory_token)).toBe("dev-vm");
	});

	for (const [what, value, outcome] of [
		["answers that it failed", "neo-cv:fail=memory\n", "failed"],
		["cannot be reached", new Error("ssh"), "unreachable"],
	] as const) {
		test(`one that ${what} leaves no computer and no token behind`, async () => {
			said = value;
			expect(await connect("dev-vm")).toBe(outcome);
			expect(computers()).toEqual([]);
			expect(tokens.authenticate(given().memory_token)).toBeNull();
		});

		test(`one that ${what} on a later install keeps what it had`, async () => {
			await connect("dev-vm");
			const first = given().memory_token;
			said = value;
			expect(await connect("dev-vm")).toBe(outcome);
			expect(live(first)).toBe("dev-vm");
			expect(tokens.authenticate(given().memory_token)).toBeNull();
			expect(computers()).toHaveLength(1);
		});
	}

	test("without private names nothing is made or run", async () => {
		expect(await connect("dev-vm", null)).toBe("no-address");
		expect(calls).toEqual([]);
		expect(h.db.select().from(apiToken).all()).toEqual([]);
	});
});

describe("the script on the machine", () => {
	const sh = ["/bin/dash", "/usr/bin/dash", "/bin/sh"].find((path) =>
		existsSync(path),
	) as string;
	const run = (claude: string | undefined) => {
		const home = join(h.dir, `home-${claude === undefined ? "none" : "one"}`);
		mkdirSync(join(home, ".local/bin"), { recursive: true });
		if (claude !== undefined) {
			const path = join(home, ".local/bin/claude");
			writeFileSync(path, claude);
			chmodSync(path, 0o755);
		}
		const out = execFileSync(sh, ["-c", MEMORY_SETTINGS_SCRIPT], {
			input: '{"memory_url":"u","memory_token":"t"}\n',
			env: { HOME: home, PATH: "/usr/bin:/bin" },
			encoding: "utf8",
		});
		return { out, home };
	};

	test("hands standard input to Claude Code's plugin settings", () => {
		const { out, home } = run(
			'#!/bin/sh\nprintf \'%s\\n\' "$*" >"$HOME/args"\ncat >"$HOME/stdin"\necho noise\n',
		);
		expect(out).toBe("neo-cv:ok\n");
		expect(readFileSync(join(home, "args"), "utf8")).toBe(
			"plugin configure neo@neo-os --values-stdin\n",
		);
		expect(readFileSync(join(home, "stdin"), "utf8")).toContain(
			'"memory_token":"t"',
		);
	});

	test("says that it failed without Claude Code or when it refuses", () => {
		expect(run("#!/bin/sh\nexit 1\n").out).toBe("neo-cv:fail=memory\n");
		expect(run(undefined).out).toBe("neo-cv:fail=memory\n");
	});
});
