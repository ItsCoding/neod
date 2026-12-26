import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { gateVsCodeTicket } from "./vscode.js";

// How long the grant of the VS Code app may last. The rest of the gate is covered in vscode.test.ts, through the real app.

const shell = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("../trpc.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../trpc.js")>()),
	requireTerminalShell: () => {
		shell.calls.push("shell");
	},
}));

const H = 3_600_000;
const T = 1_800_000_000_000;
const DEVICE = "11111111-1111-4111-8111-111111111111";

const dbs: Array<ReturnType<typeof openDb>> = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.$client.close();
	shell.calls.length = 0;
});

function ctxOf(session: { expiresAt: number; lastLoginAt: number }) {
	const db = openDb(":memory:");
	runMigrations(db);
	dbs.push(db);
	const machine = {
		ownerId: "host",
		target: "host",
		label: "This host",
		user: "user",
		vm: false,
		unusable: null,
		ssh: { host: null, port: 22 },
	};
	return {
		deps: {
			db,
			clock: () => T,
			config: { features: ["terminal", "vscode"] },
		},
		session: { id: "sign-in", ownerId: "owner", ...session },
		network: "lan",
		services: {
			vscode: {
				machineOfOwner: () => machine,
				running: () => ({ routeId: "abcdefghijkl", label: "code-neo" }),
			},
		},
		terminal: {
			list: () => [
				{
					target: "host",
					state: "attached",
					controller: { device: { id: DEVICE } },
				},
			],
			signInOf: () => "sign-in",
		},
		ip: "10.0.0.5",
	} as never;
}

describe("the grant of the VS Code app", () => {
	test("ends with the neod session (there is no 12 h login any more)", () => {
		const ends = gateVsCodeTicket(
			ctxOf({ lastLoginAt: T - 2 * H, expiresAt: T + 7 * 24 * H }),
			"host",
			DEVICE,
		);
		expect(ends).toBe(T + 7 * 24 * H);
		expect(shell.calls).toEqual(["shell"]);
	});

	test("never outlasts the neod session either", () => {
		const ends = gateVsCodeTicket(
			ctxOf({ lastLoginAt: T - 2 * H, expiresAt: T + 1 * H }),
			"host",
			DEVICE,
		);
		expect(ends).toBe(T + 1 * H);
	});
});
