import { errors } from "oidc-provider";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createAdapter, MEMORY_RECORDS_MAX } from "./adapter.js";
import { NeodUnavailable } from "./api-client.js";
import { fakeNeod, ONE } from "./test-support.js";

afterEach(() => vi.useRealTimers());

const setup = (max?: number) => {
	const neod = fakeNeod();
	const adapter = createAdapter(neod.api, max ? { max } : undefined);
	return { ...neod, adapter };
};

describe("where the provider's records go", () => {
	test("a sign-in nobody finished never reaches neod", async () => {
		const { adapter, state } = setup();
		const interaction = adapter("Interaction");
		await interaction.upsert("i1", { jti: "i1" }, 600);
		expect(await interaction.find("i1")).toEqual({ jti: "i1" });
		await interaction.destroy("i1");
		expect(await interaction.find("i1")).toBeUndefined();
		const session = adapter("Session");
		await session.upsert("s1", { jti: "s1", uid: "u1" }, 600);
		expect(await session.find("s1")).toEqual({ jti: "s1", uid: "u1" });
		expect(await session.findByUid("u1")).toEqual({ jti: "s1", uid: "u1" });
		await session.destroy("s1");
		expect(state.calls).toEqual([]);
		// an id it does not hold may be a signed-in session, which neod has
		expect(await session.find("s1")).toBeUndefined();
		expect(state.calls).toEqual(["find Session"]);
	});

	test("what is handed out is a copy", async () => {
		const { adapter } = setup();
		const interaction = adapter("Interaction");
		const payload = { jti: "i1", params: { scope: "openid" } };
		await interaction.upsert("i1", payload, 600);
		payload.params.scope = "changed";
		const found = await interaction.find("i1");
		expect(found).toEqual({ jti: "i1", params: { scope: "openid" } });
		(found as typeof payload).params.scope = "changed";
		expect(await interaction.find("i1")).toEqual({
			jti: "i1",
			params: { scope: "openid" },
		});
	});

	test("the 1001st pushes out the oldest", async () => {
		expect(MEMORY_RECORDS_MAX).toBe(1000);
		const { adapter, state } = setup();
		const interaction = adapter("Interaction");
		for (let i = 0; i <= MEMORY_RECORDS_MAX; i++)
			await interaction.upsert(`i${i}`, { jti: `i${i}` }, 600);
		expect(await interaction.find("i0")).toBeUndefined();
		expect(await interaction.find("i1")).toEqual({ jti: "i1" });
		expect(await interaction.find(`i${MEMORY_RECORDS_MAX}`)).toBeDefined();
		expect(state.calls).toEqual([]);
	});

	test("a record in memory ends with its time", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { adapter } = setup();
		const interaction = adapter("Interaction");
		await interaction.upsert("i1", { jti: "i1" }, 600);
		vi.setSystemTime(Date.now() + 601_000);
		expect(await interaction.find("i1")).toBeUndefined();
	});

	test("a signed-in session, a grant, a code and a token go to neod", async () => {
		const { adapter, state } = setup();
		await adapter("Session").upsert("s0", { jti: "s0", uid: "u1" }, 600);
		await adapter("Session").upsert(
			"s0",
			{ jti: "s0", uid: "u1", accountId: "person-sam" },
			600,
		);
		for (const model of ["Grant", "AuthorizationCode", "AccessToken"])
			await adapter(model).upsert("r1", { jti: "r1", grantId: "g1" }, 60);
		expect([...state.records.keys()]).toEqual([
			"Session s0",
			"Grant r1",
			"AuthorizationCode r1",
			"AccessToken r1",
		]);
		// the memory copy from before the sign-in is gone: neod's answer is what counts
		state.records.delete("Session s0");
		expect(await adapter("Session").find("s0")).toBeUndefined();
		await adapter("Grant").destroy("r1");
		await adapter("AccessToken").revokeByGrantId("g1");
		expect([...state.records.keys()]).toEqual([]);
	});

	test("a used code is an invalid grant", async () => {
		const { adapter } = setup();
		const codes = adapter("AuthorizationCode");
		await codes.upsert("c1", { jti: "c1" }, 60);
		await codes.consume("c1");
		expect(await codes.find("c1")).toHaveProperty("consumed");
		await expect(codes.consume("c1")).rejects.toBeInstanceOf(
			errors.InvalidGrant,
		);
	});

	test("a full neod is an error, not a record that was never kept", async () => {
		const { adapter, state } = setup();
		state.full = true;
		await expect(
			adapter("AccessToken").upsert("t1", { jti: "t1" }, 300),
		).rejects.toBeInstanceOf(NeodUnavailable);
	});

	test("an app is asked of neod every time", async () => {
		const { adapter, state } = setup();
		const clients = adapter("Client");
		expect(await clients.find(ONE.client_id)).toMatchObject({
			client_id: ONE.client_id,
			redirect_uris: ONE.redirect_uris,
		});
		state.clients = [];
		expect(await clients.find(ONE.client_id)).toBeUndefined();
		expect(state.calls).toEqual(["client", "client"]);
	});
});
