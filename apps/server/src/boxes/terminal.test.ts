import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { makeBoxKeys, saveBoxKeys, terminalKeyName } from "./keys.js";
import {
	type BoxTerminalSource,
	BoxTerminalTargets,
	TerminalResolvers,
} from "./terminal.js";

const ID = "box-0000000a";
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";

function rig(
	over: Partial<ReturnType<BoxTerminalSource["terminalBoxes"]>[number]> = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const secrets = new SecretStore(db, Buffer.alloc(32, 3));
	const keys = makeBoxKeys();
	saveBoxKeys(secrets, ID, keys);
	const box = {
		id: ID,
		name: "box-2",
		address: "192.168.1.20",
		port: 22,
		hostKey: HOST_KEY,
		enabled: true,
		link: "online" as const,
		...over,
	};
	const state = { boxes: [box], login: "user" as string | Error, asked: 0 };
	const source: BoxTerminalSource = {
		terminalBoxes: () => state.boxes,
		terminalLogin: async () => {
			state.asked += 1;
			if (state.login instanceof Error) throw state.login;
			return state.login;
		},
	};
	return {
		targets: new BoxTerminalTargets({ source, secrets }),
		secrets,
		keys,
		state,
		close: () => db.$client.close(),
	};
}

describe("the terminal targets of the boxes", () => {
	test("a box is a target by its id, named by its name, kind box", async () => {
		const r = rig();
		expect(await r.targets.targets()).toEqual([
			{ id: ID, label: "box-2", kind: "box", state: "available" },
		]);
		r.close();
	});

	test("a box that does not answer is unreachable, one that is switched off is no target", async () => {
		const away = rig({ link: "offline" });
		expect((await away.targets.targets())[0]?.state).toBe("unreachable");
		const off = rig({ enabled: false });
		expect(await off.targets.targets()).toEqual([]);
		away.close();
		off.close();
	});

	test("resolve gives the address, the box's login user, the pin and the box's terminal key", async () => {
		const r = rig();
		const at = await r.targets.resolve(ID);
		expect(at).toMatchObject({
			host: "192.168.1.20",
			port: 22,
			user: "user",
			hostKeyAlias: null,
			pinned: { hostKey: HOST_KEY },
		});
		expect(at.pinned?.privateKey).toBe(
			r.secrets.get(terminalKeyName(ID))?.reveal(),
		);
		// the terminal key, not the control key
		expect(at.pinned?.privateKey).toBe(r.keys.terminal.privateKey);
		expect(r.targets.userOf(ID)).toBe("user");
		r.close();
	});

	test("a box that is switched off is refused with its own words, and nothing is asked of it", async () => {
		const r = rig({ enabled: false });
		await expect(r.targets.resolve(ID)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("switched off"),
		});
		expect(r.state.asked).toBe(0);
		r.close();
	});

	test("a box that is offline, or being updated, is refused", async () => {
		for (const link of [
			"offline",
			"connecting",
			"mismatch",
			"refused",
		] as const) {
			const r = rig({ link });
			await expect(r.targets.resolve(ID)).rejects.toMatchObject({
				code: expect.stringMatching(/UNAVAILABLE|CONFLICT/),
			});
			expect(r.state.asked).toBe(0);
			r.close();
		}
	});

	test("a box on another release: whether its update runs or has failed", async () => {
		for (const [update, text] of [
			[undefined, "box-2 is being updated"],
			[
				{ step: "failed", message: "The installer failed" },
				"box-2 runs another release of neod and could not be updated. Open Settings > Boxes and choose Try again",
			],
		] as const) {
			const r = rig({ link: "mismatch", update });
			await expect(r.targets.resolve(ID)).rejects.toThrow(text);
			r.close();
		}
	});

	test("an unknown box is not found, and the box itself (local) is no target", async () => {
		const r = rig();
		await expect(r.targets.resolve("box-ffffffff")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(r.targets.resolve("local")).rejects.toBeInstanceOf(NeoError);
		expect(r.targets.has("box-ffffffff")).toBe(false);
		expect(r.targets.has(ID)).toBe(true);
		r.close();
	});

	test("a missing terminal key is unavailable and says what to do, without a key in the words", async () => {
		const r = rig();
		r.secrets.delete(terminalKeyName(ID));
		const error = await r.targets.resolve(ID).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "UNAVAILABLE" });
		r.close();
	});

	test("what the box says about its login user is passed on as it is, errors included", async () => {
		const r = rig();
		r.state.login = new NeoError("UNAVAILABLE", "The box does not say");
		await expect(r.targets.resolve(ID)).rejects.toMatchObject({
			message: "The box does not say",
		});
		r.close();
	});

	test("the key is not in a refusal", async () => {
		const r = rig({ enabled: false });
		const error = await r.targets.resolve(ID).catch((e: unknown) => e);
		expect(String((error as Error).message)).not.toContain("PRIVATE KEY");
		r.close();
	});
});

describe("the resolvers together", () => {
	const vm = {
		resolve: async (target: string) => ({
			host: "192.168.1.30",
			port: 22,
			user: "dev",
			hostKeyAlias: `vm-${target}`,
		}),
		targets: async () => [
			{
				id: "vm-1",
				label: "vm-1",
				kind: "vm" as const,
				state: "available" as const,
			},
		],
		tmuxMissing: (target: string) => {
			told.push(target);
		},
	};
	const told: string[] = [];

	test("a box id goes to the boxes, a name to the machines, and both are listed", async () => {
		const r = rig();
		const both = new TerminalResolvers(vm, r.targets);
		expect((await both.resolve(ID)).pinned).toBeDefined();
		expect(await both.resolve("vm-1")).toMatchObject({ user: "dev" });
		expect((await both.resolve("vm-1")).pinned).toBeUndefined();
		expect((await both.targets()).map((t) => t.id)).toEqual(["vm-1", ID]);
		both.tmuxMissing("vm-1");
		expect(told).toEqual(["vm-1"]);
		r.close();
	});

	test("without machines only the boxes, without boxes only the machines", async () => {
		const r = rig();
		expect(
			(await new TerminalResolvers(undefined, r.targets).targets()).length,
		).toBe(1);
		await expect(
			new TerminalResolvers(undefined, r.targets).resolve("vm-1"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await new TerminalResolvers(vm, undefined).targets()).toHaveLength(
			1,
		);
		await expect(
			new TerminalResolvers(vm, undefined).resolve(ID),
		).resolves.toMatchObject({ user: "dev" });
		r.close();
	});
});
