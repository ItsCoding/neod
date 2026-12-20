import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { picturesOf } from "../../../../tests/support/fake-anthropic/rules.js";
import { testPng } from "../../../../tests/support/png.js";
import {
	type AppHarness,
	createAppHarness,
	type Session,
} from "../../test/assistant-app.js";
import type { ToolDef } from "./registry.js";

// The screenshot route, and the step part that points at a screenshot: the picture the page shows is exactly the one the model saw.

let h: AppHarness;
let owner: Session;
afterEach(async () => {
	await h?.close();
});

const PNG = testPng(40, 30, 9);
const saved: string[] = [];

const shoot: ToolDef<{ machine: string }> = {
	name: "shoot",
	description: "takes a screenshot and clicks",
	risk: "read",
	input: z.object({ machine: z.string() }),
	async execute(input, ctx) {
		const { id } = await ctx.shots.save(PNG, {
			machine: input.machine,
			stepNo: 1,
		});
		saved.push(id);
		ctx.emit({
			type: "data-console-action",
			data: {
				machine: input.machine,
				kind: "left_click",
				x: 12,
				y: 34,
				label: "Click OK",
				at: 1,
			},
		});
		return { text: "clicked", shotIds: [id] };
	},
};

async function run() {
	h = await createAppHarness({ tools: [shoot as unknown as ToolDef<never>] });
	owner = await h.login();
	h.fake.script([
		{
			content: [{ type: "tool_use", name: "shoot", input: { machine: "vm1" } }],
		},
		{ content: [{ type: "text", text: "done" }] },
	]);
	const chat = await owner.createChat({ level: "auto" });
	const res = await owner.send(chat, { text: "go" });
	return { chat, res, shotId: saved.at(-1) as string };
}

describe("the step part", () => {
	test("a step with a screenshot and a click tells the page the machine, the picture and the place", async () => {
		const { res, shotId } = await run();
		const steps = res.chunks.filter((chunk) => chunk.type === "data-step");
		expect(steps).toEqual([
			{
				type: "data-step",
				data: {
					stepNo: 1,
					machine: "vm1",
					shotId,
					x: 12,
					y: 34,
					label: "Click OK",
				},
			},
		]);
		// the click part itself is in the stream too
		expect(
			res.chunks.some((chunk) => chunk.type === "data-console-action"),
		).toBe(true);
	});
});

describe("GET /api/assistant/shots/:id.png", () => {
	test("serves exactly the PNG the model saw, never cached", async () => {
		const { shotId } = await run();
		const res = await h.app.inject({
			url: `/api/assistant/shots/${shotId}.png`,
			headers: { cookie: owner.cookie, origin: "https://neo.test" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("image/png");
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["content-security-policy"]).toContain("sandbox");
		expect(Buffer.from(res.rawPayload).equals(PNG)).toBe(true);
		// what the model got is the same bytes
		const second = h.fake.requests()[1];
		const [picture] = picturesOf(second?.body ?? { messages: [] });
		const data = (picture?.block as { source?: { data?: string } } | undefined)
			?.source?.data;
		expect(
			Buffer.from(data ?? "", "base64").equals(Buffer.from(res.rawPayload)),
		).toBe(true);
	});

	test("a request without a session is 401, one from another site 403, an unknown or odd id 404", async () => {
		const { shotId } = await run();
		const url = `/api/assistant/shots/${shotId}.png`;
		expect((await h.app.inject({ url })).statusCode).toBe(401);
		const crossSite = await h.app.inject({
			url,
			headers: { cookie: owner.cookie, "sec-fetch-site": "cross-site" },
		});
		expect(crossSite.statusCode).toBe(403);
		const foreignOrigin = await h.app.inject({
			url,
			headers: { cookie: owner.cookie, origin: "https://evil.test" },
		});
		expect(foreignOrigin.statusCode).toBe(403);
		for (const odd of [
			"/api/assistant/shots/nope.png",
			`/api/assistant/shots/${shotId}`,
			`/api/assistant/shots/${shotId}.jpg`,
			"/api/assistant/shots/..%2F..%2Fetc%2Fpasswd.png",
			"/api/assistant/shots/.png",
		]) {
			const res = await h.app.inject({
				url: odd,
				headers: { cookie: owner.cookie, origin: "https://neo.test" },
			});
			expect(res.statusCode, odd).toBe(404);
		}
	});

	test("the picture is gone with its chat", async () => {
		const { chat, shotId } = await run();
		expect(readdirSync(join(h.dir, "shots"))).toHaveLength(1);
		await owner.mutate("assistant.chats.remove", { id: chat });
		const res = await h.app.inject({
			url: `/api/assistant/shots/${shotId}.png`,
			headers: { cookie: owner.cookie, origin: "https://neo.test" },
		});
		expect(res.statusCode).toBe(404);
		expect(readdirSync(join(h.dir, "shots"))).toHaveLength(0);
	});

	test("with the feature off there is no route", async () => {
		h = await createAppHarness({ features: ["home"] });
		owner = await h.login();
		const res = await h.app.inject({
			url: "/api/assistant/shots/a.png",
			headers: { cookie: owner.cookie },
		});
		expect(res.statusCode).toBe(404);
	});
});
