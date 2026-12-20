import { type ToolRisk, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	type Session,
	until,
} from "../../test/assistant-app.js";
import { audit, setting } from "../db/schema.js";
import type { ToolDef } from "./registry.js";

// The transport rule for the tools, through the real server and the real routers (spec 3 and 7.2): a router call never waits for a
// sign-in (no 12 h login any more); the classes `control` and `shell` are gated before
// the tool runs, whatever the tool does; the rows the routers write say `assistant` and the chat; a logout stops the run.

let h: AppHarness;
let owner: Session;
const ran: string[] = [];

afterEach(async () => {
	await h?.close();
	ran.length = 0;
});

const HOUR = 3_600_000;
const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const call = (name: string, input: Record<string, unknown> = {}) => ({
	content: [{ type: "tool_use" as const, name, input }],
});

/** A tool that calls a router procedure behind `recentLoginProcedure` (the price of a kilowatt hour), and no gate. */
const price = (risk: ToolRisk = "safe"): ToolDef<never> =>
	({
		name: "set_price",
		description: "sets the electricity price",
		risk,
		input: z.object({}),
		async execute(
			_input: unknown,
			ctx: Parameters<ToolDef<never>["execute"]>[1],
		) {
			const stored = await ctx.caller.settings.activity.price.set({
				perKwh: 0.31,
				currency: "EUR",
			});
			ran.push("price");
			return { text: `price ${stored?.perKwh}` };
		},
	}) as unknown as ToolDef<never>;

/** A tool of a class that touches no router and calls no gate. */
const plain = (name: string, risk: ToolRisk): ToolDef<never> =>
	({
		name,
		description: `plain ${name}`,
		risk,
		input: z.object({}),
		async execute() {
			ran.push(name);
			return { text: `${name} ran` };
		},
	}) as unknown as ToolDef<never>;

async function start(
	tools: ToolDef<never>[],
	features = ["home", "assistant", "activity"],
	stopGraceMs?: number,
) {
	h = await createAppHarness({
		tools,
		features: features as never,
		...(stopGraceMs !== undefined && { stopGraceMs }),
	});
	owner = await h.login();
}

const stateOf = async (chat: string) => (await owner.chat(chat)).chat.state;
const priceRows = () =>
	h.db
		.select()
		.from(setting)
		.all()
		.filter((row) => row.key === "activity.price");
const sessionOf = (session: Session) => {
	const found = h.auth.validate(session.cookie, "lan");
	if (!found) throw new Error("no session");
	return found;
};

describe("a router call made hours after the sign-in", () => {
	test("a call hours after the sign-in goes through the first time: the run never waits and nothing is said", async () => {
		await start([price()]);
		h.fake.script([call("set_price"), say("price set")]);
		const chat = await owner.createChat({ level: "auto" });
		h.clock.now += 13 * HOUR;
		await owner.send(chat, { text: "set the price" });
		expect(ran).toEqual(["price"]);
		expect(priceRows()).toHaveLength(1);
		expect(await stateOf(chat)).toBe("idle");
		// the model got the result of the call, not a refusal
		const [, second] = h.fake.requests();
		expect(JSON.stringify(second?.body)).toContain("price 0.31");
	});

	test("a login that is recent needs no wait: the call goes through the first time and nothing is said", async () => {
		await start([price()]);
		h.fake.script([call("set_price"), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(ran).toEqual(["price"]);
	});

	test("the dotted spelling of an Assistant route is refused, and so is `_def`, from inside a run", async () => {
		const outcomes: string[] = [];
		const probe = {
			name: "probe",
			description: "tries the other spellings",
			risk: "read",
			input: z.object({}),
			async execute(_input: unknown, ctx: { caller: Record<string, unknown> }) {
				for (const attempt of [
					() => (ctx.caller["assistant.approve"] as () => unknown)(),
					() => ctx.caller._def,
					() => (ctx.caller.assistant as { approve(): unknown }).approve(),
				]) {
					try {
						await attempt();
						outcomes.push("reached");
					} catch (error) {
						outcomes.push((error as Error).message);
					}
				}
				return { text: "tried" };
			},
		} as unknown as ToolDef<never>;
		await start([probe]);
		h.fake.script([call("probe"), say("done")]);
		await owner.send(await owner.createChat({ level: "auto" }), { text: "go" });
		expect(outcomes).toEqual([
			"A tool cannot use the Assistant's own controls",
			"That is not a router path a tool can use",
			"A tool cannot use the Assistant's own controls",
		]);
	});
});

describe("the classes that act like a shell are gated by the turn, whatever the tool does", () => {
	const classes: Array<[string, ToolRisk]> = [
		["a control tool", "control"],
		["a shell tool", "shell"],
	];

	test.each(classes)(
		"%s: a login hours old needs no wait: the tool runs at once and nothing is audited",
		async (_label, risk) => {
			await start([plain("act", risk)]);
			h.fake.script([call("act"), say("done")]);
			const chat = await owner.createChat({ level: "auto" });
			h.clock.now += 13 * HOUR;
			await owner.send(chat, { text: "go" });
			expect(ran).toEqual(["act"]);
			expect(
				h.db
					.select()
					.from(audit)
					.all()
					.filter((row) => row.action.startsWith("terminal.refused")),
			).toEqual([]);
		},
	);

	test.each(classes)(
		"%s: a request that came in over plain HTTP from the LAN is refused with the terminal's sentence, audited, and the tool never runs",
		async (_label, risk) => {
			await start([plain("act", risk)]);
			h.fake.script([call("act"), say("could not")]);
			const chat = await owner.createChat({ level: "auto" });
			const done = await owner.send(chat, { text: "go" }, {}, "192.168.1.50");
			expect(done.status).toBe(200);
			expect(ran).toEqual([]);
			const [, second] = h.fake.requests();
			expect(JSON.stringify(second?.body)).toContain(TRANSPORT_REFUSED_MESSAGE);
			const rows = h.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action === "terminal.refused transport");
			expect(rows).toHaveLength(1);
			expect(await stateOf(chat)).toBe("idle");
		},
	);

	test("a fresh login on a loopback request runs a control or shell tool at once, with no wait and no audit row", async () => {
		await start([plain("act", "control"), plain("sh", "shell")]);
		h.fake.script([call("act"), call("sh"), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(ran).toEqual(["act", "sh"]);
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action.startsWith("terminal.refused")),
		).toEqual([]);
	});

	test.each([["read" as const], ["safe" as const]])(
		"a %s tool is not gated: it runs on a login older than 12 h and on a LAN peer",
		async (risk) => {
			await start([plain("act", risk)]);
			h.fake.script([call("act"), say("done")]);
			const chat = await owner.createChat({ level: "auto" });
			h.clock.now += 13 * HOUR;
			await owner.send(chat, { text: "go" }, {}, "192.168.1.50");
			expect(ran).toEqual(["act"]);
		},
	);
});

describe("a logout while a run is going", () => {
	test("stops a run that is held in a tool: the next model call is never made", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = {
			name: "slow",
			description: "holds the run",
			risk: "read",
			input: z.object({}),
			async execute() {
				await held;
				ran.push("slow");
				return { text: "slow done" };
			},
		} as unknown as ToolDef<never>;
		// A stop grace far beyond the test: the slot stays `stopping` until the tool is released, so that nothing here depends on timing.
		await start([slow], undefined, 60_000);
		h.fake.script([call("slow"), say("never said")]);
		const chat = await owner.createChat({ level: "auto" });
		const sent = owner.send(chat, { text: "go" });
		await until(() => h.fake.requests().length === 1);
		h.auth.revoke(sessionOf(owner).id);
		await until(
			async () => h.assistant.service.slot.current()?.state === "stopping",
		);
		release();
		await sent;
		expect(h.fake.requests()).toHaveLength(1);
		expect(h.assistant.service.slot.current()).toBeNull();
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action === "assistant.run.stop signed-out"),
		).toEqual([expect.objectContaining({ actor: "assistant", target: chat })]);
	});

	test("a run whose session is fine is not stopped by the poll", async () => {
		await start([plain("act", "read")]);
		h.fake.script([call("act"), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action === "assistant.run.stop signed-out"),
		).toEqual([]);
	});
});
