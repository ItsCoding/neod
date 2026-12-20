import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	type Session,
} from "../../test/assistant-app.js";
import { audit } from "../db/schema.js";
import type { ToolDef } from "./registry.js";

// The rows the routers write for a call a tool made (spec 3 and 7): actor `assistant`, the chat id, and the router's own target and
// address. The same call from the panel stays the owner's.

let h: AppHarness;
let owner: Session;

afterEach(async () => {
	await h?.close();
});

const call = (name: string) => ({
	content: [{ type: "tool_use" as const, name, input: {} }],
});
const say = (text: string) => ({ content: [{ type: "text" as const, text }] });

/** A tool that changes a setting through its router (the electricity price). */
const setPrice = {
	name: "set_price",
	description: "sets the electricity price",
	risk: "safe",
	input: z.object({}),
	async execute(
		_input: unknown,
		ctx: Parameters<ToolDef<never>["execute"]>[1],
	) {
		await ctx.caller.settings.activity.price.set({
			perKwh: 0.31,
			currency: "EUR",
		});
		return { text: "price set" };
	},
} as unknown as ToolDef<never>;

describe("the audit rows the routers write for a call of a tool", () => {
	test("a tool's call is audited as `assistant` with the chat id, and the router's own target and address; the panel's call is the owner's", async () => {
		h = await createAppHarness({
			tools: [setPrice],
			features: ["home", "assistant", "activity"],
		});
		owner = await h.login();
		h.fake.script([call("set_price"), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		const viaPanel = await owner.mutate("settings.activity.price.set", {
			perKwh: 0.5,
			currency: "EUR",
		});
		expect(viaPanel.status).toBe(200);
		const rows = h.db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action === "settings.activity.price.set");
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			actor: "assistant",
			target: "0.31 EUR per kWh",
			detail: { chatId: chat },
		});
		expect(rows[1]).toMatchObject({
			actor: "owner",
			target: "0.5 EUR per kWh",
			detail: null,
		});
		// the turn's own row for the call says the same actor, and is the only other row about the call
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action === "assistant.tool.ran set_price"),
		).toEqual([expect.objectContaining({ actor: "assistant", target: chat })]);
	});
});
