import { errors } from "oidc-provider";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createAdapter, MEMORY_RECORDS_MAX, SignInsFull } from "./adapter.js";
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

	test("full, a newcomer of the only network is refused and nobody is pushed out", async () => {
		expect(MEMORY_RECORDS_MAX).toBe(1000);
		const { adapter, state } = setup(3);
		const interaction = adapter("Interaction");
		for (let i = 0; i < 3; i++)
			await interaction.upsert(`i${i}`, { jti: `i${i}` }, 600);
		await expect(
			interaction.upsert("i3", { jti: "i3" }, 600),
		).rejects.toBeInstanceOf(SignInsFull);
		expect(await interaction.find("i0")).toEqual({ jti: "i0" });
		// one that is under way goes on
		await interaction.upsert("i0", { jti: "i0", step: 2 }, 600);
		expect(await interaction.find("i0")).toEqual({ jti: "i0", step: 2 });
		expect(state.calls).toEqual([]);
	});

	test("one network cannot push out the sign-ins of others", async () => {
		const neod = fakeNeod();
		let network = "";
		const interaction = createAdapter(neod.api, {
			max: 10,
			perNetwork: 8,
			quiet: 2,
			network: () => network,
		})("Interaction");
		const start = (from: string, id: string) => {
			network = from;
			return interaction.upsert(id, { jti: id }, 600);
		};
		await start("home", "mine");
		for (let i = 0; i < 8; i++) await start("flood", `f${i}`);
		// a network holds so many and no more, also while there is room
		await expect(start("flood", "f8")).rejects.toBeInstanceOf(SignInsFull);
		await start("cafe", "theirs");
		// full: the busiest network's newcomer is refused, a quiet one gets the place of the busiest one's oldest
		await expect(start("flood", "f9")).rejects.toBeInstanceOf(SignInsFull);
		await start("train", "new");
		expect(await interaction.find("f0")).toBeUndefined();
		for (const id of ["mine", "theirs", "new", "f1"])
			expect(await interaction.find(id), id).toBeDefined();
	});

	test("full of networks that hold little, nobody is pushed out", async () => {
		const neod = fakeNeod();
		let network = "";
		const interaction = createAdapter(neod.api, {
			max: 4,
			perNetwork: 8,
			quiet: 2,
			network: () => network,
		})("Interaction");
		for (let i = 0; i < 4; i++) {
			network = `n${i}`;
			await interaction.upsert(`i${i}`, { jti: `i${i}` }, 600);
		}
		network = "late";
		await expect(
			interaction.upsert("x", { jti: "x" }, 600),
		).rejects.toBeInstanceOf(SignInsFull);
		for (let i = 0; i < 4; i++)
			expect(await interaction.find(`i${i}`)).toBeDefined();
	});

	test("a record in memory ends with its time", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { adapter } = setup();
		const interaction = adapter("Interaction");
		await interaction.upsert("i1", { jti: "i1" }, 600);
		vi.setSystemTime(Date.now() + 601_000);
		expect(await interaction.find("i1")).toBeUndefined();
	});

	test("a record written while the clock was ahead has ended once the clock is right", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { adapter } = setup();
		const interaction = adapter("Interaction");
		const right = Date.now();
		vi.setSystemTime(right + 86_400_000);
		await interaction.upsert("i1", { jti: "i1" }, 600);
		vi.setSystemTime(right);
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
