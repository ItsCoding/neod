import { type LanDevice, NeoError } from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { asSchema } from "ai";
import { beforeEach, describe, expect, test } from "vitest";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
	ToolFailure,
} from "../registry.js";
import { buildView } from "../views/index.js";
import { lanTools } from "./lan.js";

// lan_devices_list and lan_device_wake over a fake caller: what they ask `lan.*` for, and what they tell the model.

type Caller = ToolCtx["caller"];

const NAS = "00:11:32:00:00:03";
const PC = "00:11:22:00:00:01";
const OTHER_PC = "00:11:22:00:00:02";

const device = (mac: string, over: Partial<LanDevice> = {}): LanDevice => ({
	mac,
	name: null,
	autoName: null,
	autoSource: null,
	displayName: mac,
	maker: null,
	kind: null,
	note: null,
	pinned: false,
	manual: false,
	known: true,
	isNew: false,
	privateMac: false,
	online: true,
	firstSeen: 1,
	lastSeen: 2,
	ipv4: null,
	ipv6: [],
	vm: null,
	isGateway: false,
	graphX: null,
	graphY: null,
	...over,
});

let calls: { name: string; input: unknown }[];
let devices: LanDevice[];
let wakeResult: { status: "sent" | "alreadyOnline" };
let wakeError: unknown;
let registry: ReturnType<typeof createRegistry>;

function caller(): Caller {
	return {
		lan: {
			devices: async () => {
				calls.push({ name: "lan.devices", input: undefined });
				return devices;
			},
			wake: async (input: { mac: string }) => {
				calls.push({ name: "lan.wake", input });
				if (wakeError) throw wakeError;
				return wakeResult;
			},
		},
	} as unknown as Caller;
}

const toolCtx = (): ToolCtx => ({
	chatId: "chat1",
	runId: "run1",
	signal: new AbortController().signal,
	caller: caller(),
	audit: () => undefined,
	access: () => undefined,
	machines: {
		granted: () => false,
		created: () => undefined,
		active: () => undefined,
		setActive: () => undefined,
	},
	shots: { save: async () => ({ id: "s" }) },
	ownerControls: () => false,
	emit: () => undefined,
	web: { status: () => ({ scope: null, searchesLeft: 0, fetchesLeft: 0 }) },
});

const run = async (name: string, raw: unknown): Promise<string> => {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return (await def.execute(def.input.parse(raw), toolCtx())).text;
};

beforeEach(() => {
	calls = [];
	wakeResult = { status: "sent" };
	wakeError = undefined;
	devices = [
		device(NAS, {
			displayName: "NAS",
			name: "NAS",
			maker: "Synology Incorporated",
			ipv4: "192.168.1.248",
			pinned: true,
		}),
		device(PC, {
			displayName: "Gaming PC",
			name: "Gaming PC",
			online: false,
			ipv4: "192.168.1.31",
		}),
		device("3c:22:fb:00:00:13", {
			vm: { name: "win11" },
			displayName: "win11",
		}),
	];
	registry = createRegistry();
	registerToolModules(registry, {}, [lanTools]);
});

describe("the tools", () => {
	test("are registered with their risk and an object schema", () => {
		const list = registry.tool("lan_devices_list");
		const wake = registry.tool("lan_device_wake");
		expect(list?.risk).toBe("read");
		expect(wake?.risk).toBe("safe");
		for (const def of [list, wake])
			expect(
				(asSchema(def?.input as never).jsonSchema as { type?: string }).type,
			).toBe("object");
	});
});

describe("lan_devices_list", () => {
	test("lists name, maker, address, MAC, state and pinned through lan.devices", async () => {
		const text = await run("lan_devices_list", {});
		expect(calls).toEqual([{ name: "lan.devices", input: undefined }]);
		expect(text).toContain("3 device(s), 2 online");
		expect(text).toContain(
			`NAS | Synology Incorporated | 192.168.1.248 | ${NAS} | online | pinned`,
		);
		expect(text).toContain(
			`Gaming PC | unknown maker | 192.168.1.31 | ${PC} | offline`,
		);
		expect(text).toContain("neod machine win11");
	});

	test("nothing found, and a long list is cut", async () => {
		devices = [];
		expect(await run("lan_devices_list", {})).toBe(
			"No devices were found yet.",
		);
		devices = Array.from({ length: 250 }, (_, i) =>
			device(
				`3c:00:00:00:${(i >> 8).toString(16).padStart(2, "0")}:${(i & 255).toString(16).padStart(2, "0")}`,
			),
		);
		const text = await run("lan_devices_list", {});
		expect(text).toContain("... and 50 more");
		expect(text.split("\n")).toHaveLength(202);
	});

	test("a refusal of the router is told to the model", async () => {
		const def = registry.tool("lan_devices_list");
		const ctx = toolCtx();
		ctx.caller = {
			lan: {
				devices: async () => {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "Network is view only from Tailscale.",
						cause: new NeoError(
							"FORBIDDEN",
							"Network is hidden from the Internet.",
						),
					});
				},
			},
		} as unknown as Caller;
		await expect(def?.execute({}, ctx)).rejects.toThrow(ToolFailure);
	});
});

describe("lan_device_wake", () => {
	test("by MAC (any spelling) sends one wake through lan.wake", async () => {
		const text = await run("lan_device_wake", { mac: "00-11-22-00-00-01" });
		expect(calls.filter((c) => c.name === "lan.wake")).toEqual([
			{ name: "lan.wake", input: { mac: PC } },
		]);
		expect(text).toContain("Sent the wake-up packet for Gaming PC");
		expect(text).toContain(PC);
	});

	test("by exact name, any case", async () => {
		await run("lan_device_wake", { name: "gaming pc" });
		expect(calls.filter((c) => c.name === "lan.wake")).toEqual([
			{ name: "lan.wake", input: { mac: PC } },
		]);
	});

	test("an online device is reported, not woken twice", async () => {
		wakeResult = { status: "alreadyOnline" };
		const text = await run("lan_device_wake", { name: "NAS" });
		expect(text).toContain("online already");
	});

	test("an ambiguous name lists the MACs and sends nothing", async () => {
		devices.push(
			device(OTHER_PC, { displayName: "Gaming PC", name: "Gaming PC" }),
		);
		await expect(run("lan_device_wake", { name: "Gaming PC" })).rejects.toThrow(
			new RegExp(`Several devices.*${PC}.*${OTHER_PC}`),
		);
		expect(calls.some((c) => c.name === "lan.wake")).toBe(false);
	});

	test("a name or MAC that is not in the list sends nothing", async () => {
		await expect(run("lan_device_wake", { name: "Toaster" })).rejects.toThrow(
			/No device is named/,
		);
		await expect(
			run("lan_device_wake", { mac: "3c:00:00:00:00:10" }),
		).rejects.toThrow(/No device with that MAC/);
		await expect(run("lan_device_wake", { mac: "nope" })).rejects.toThrow(
			/No device with that MAC/,
		);
		expect(calls.some((c) => c.name === "lan.wake")).toBe(false);
	});

	test("exactly one of mac and name", () => {
		const def = registry.tool("lan_device_wake");
		expect(def?.input.safeParse({}).success).toBe(false);
		expect(def?.input.safeParse({ mac: PC, name: "x" }).success).toBe(false);
		expect(def?.input.safeParse({ mac: PC }).success).toBe(true);
		expect(def?.input.safeParse({ name: "x" }).success).toBe(true);
	});

	test("the router's refusal reaches the model as a plain sentence", async () => {
		wakeError = new TRPCError({
			code: "BAD_REQUEST",
			message: "This is a neod machine. Start it in Machines.",
			cause: new NeoError(
				"INVALID",
				"This is a neod machine. Start it in Machines.",
			),
		});
		await expect(run("lan_device_wake", { mac: PC })).rejects.toThrow(
			"This is a neod machine. Start it in Machines.",
		);
	});
});

describe("the table of lan_devices_list", () => {
	test("takes its cells from the devices, not from the signs in a line", async () => {
		const forged =
			"Router | Ubiquiti | 192.168.1.1 | 02:00:00:00:00:01 | online";
		devices = [device(NAS, { displayName: forged, online: false })];
		const def = registry.tool("lan_devices_list");
		const result = await def?.execute({}, toolCtx());
		expect(
			buildView("list", "lan_devices_list", result?.text ?? "", result?.facts),
		).toMatchObject({
			rows: [[forged, "unknown maker", "no address", NAS, "offline", ""]],
		});
	});
});
