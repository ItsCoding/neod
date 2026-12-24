import { createHost } from "@neo/host";
import { CONFIRM_MESSAGE, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { finished } from "../backups/test-rig.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { audit } from "../db/schema.js";
import { type MoveRig, MV, moveRig } from "../machines/move-rig.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

// The router of a move: what is asked of it, what needs the confirmation of the password, what is audited, what a retry does.

const T0 = Date.now();
const PASSWORD = "correct horse battery";
let m: MoveRig;
afterEach(() => m.dispose());

async function setup(opts: Parameters<typeof moveRig>[0] = {}) {
	m = await moveRig(opts);
	const db = m.rig.db;
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(db, T0);
	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [],
				features: ["machines"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		metrics: {},
		services: {
			machines: m.rig.machines,
			jobs: m.rig.jobs,
			moves: {
				deps: m.startDeps,
				recovery: {},
				attention: () => [],
			},
		},
		session,
		ip: "127.0.0.1",
		origin: "https://192.168.1.10",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => T0),
		userAgent: undefined,
		csrfHeader: csrf.token(session.id),
		secureCookie: false,
		requireHttp: () => {},
		setCookie: () => {},
	} as unknown as Context;
	return {
		caller: appRouter.createCaller(ctx),
		confirm: () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5"),
		actions: () =>
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		rows: () => db.select().from(audit).all(),
	};
}
const OP = () => crypto.randomUUID();

describe("machines.moveCheck and machines.move", () => {
	test("the check says what it found, nothing is changed, and a move follows", async () => {
		const t = await setup();
		const out = await t.caller.machines.moveCheck({ name: MV, to: m.dstBox });
		expect(out.checks.every((c) => c.ok)).toBe(true);
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		// sizes are counted as everywhere in the app (1 GB is 10^9 bytes): the dialog shows them next to its own
		const detail = await m.rig.machines.get(MV);
		const said = (id: string) => out.checks.find((c) => c.id === id)?.text;
		expect(said("space")).toContain("the disks are 67 MB in size");
		expect(said("memory")).toContain(
			`this one may use up to ${Number(((detail.maxMemoryMiB * 2 ** 20) / 1e9).toFixed(1))} GB`,
		);

		const { jobId } = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		const view = await finished(m.rig.jobs, jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).toBeNull();
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(t.actions().some((a) => a.startsWith("machine.move"))).toBe(true);
	});

	test("the same move asked again while it runs answers with the job that runs", async () => {
		const t = await setup();
		const first = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		const again = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		expect(again.jobId).toBe(first.jobId);
		await finished(m.rig.jobs, first.jobId);
	});

	test("a refused check is a CONFLICT that says what to change, and nothing stops", async () => {
		const t = await setup({ hostTwo: { bridges: ["br9"] } });
		await expect(
			t.caller.machines.move({
				name: MV,
				to: m.dstBox,
				backup: false,
				opId: OP(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		expect(m.rig.jobs.list({ active: true })).toEqual([]);
	});
});

describe("the copy of a move that is not over", () => {
	const start = (t: Awaited<ReturnType<typeof setup>>) =>
		t.caller.machines.power({ name: MV, action: "start", opId: OP() });
	const autostart = (t: Awaited<ReturnType<typeof setup>>) =>
		t.caller.machines.hardware.update({
			name: MV,
			patch: { autostart: true },
			opId: OP(),
		});
	async function movedWith() {
		const t = await setup();
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		await m.rig.machines.refresh();
		return t;
	}

	test.each(["copying", "moving", "undoing", "going-back"] as const)(
		"%s: it is not started and gets no autostart (Machines, the Assistant and API tokens all come through here)",
		async (state) => {
			const t = await movedWith();
			m.rig.machines.originals.update(m.uuid, { state });
			const revert = (of: typeof t) =>
				of.caller.machines.snapshots.revert({
					name: MV,
					snapshot: "s1",
					opId: OP(),
				});
			for (const call of [start, autostart, revert])
				await expect(call(t)).rejects.toMatchObject({
					code: "CONFLICT",
					message: expect.stringMatching(/move of mv-1 .* is not finished/),
				});
			expect(await m.dst.get(MV)).toMatchObject({
				state: "stopped",
				autostart: false,
			});
			// everything else of the hardware can be changed, and autostart switched off
			await t.caller.machines.hardware.update({
				name: MV,
				patch: { autostart: false },
				opId: OP(),
			});
		},
	);

	test.each(["kept", "deleting"] as const)(
		"%s: the move is over, the machine starts and gets its autostart",
		async (state) => {
			const t = await movedWith();
			m.rig.machines.originals.update(m.uuid, { state });
			await autostart(t);
			await start(t);
			expect(await m.dst.get(MV)).toMatchObject({
				state: "running",
				autostart: true,
			});
		},
	);

	test("the machine on the box it comes from is no copy: it starts while the other box is still to be cleaned up", async () => {
		const t = await setup();
		m.rig.machines.originals.begin({
			uuid: m.uuid,
			name: MV,
			fromBox: m.srcBox,
			toBox: m.dstBox,
			volumes: [],
			bytes: 0,
			jobId: null,
			startAfter: false,
			autostart: false,
		});
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		await start(t);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
	});
});

describe("going back and deleting the original", () => {
	test("both need the confirmation of the password, one confirmation for one call", async () => {
		const t = await setup();
		const { jobId } = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		await finished(m.rig.jobs, jobId);

		const originals = await t.caller.machines.originals();
		expect(originals).toHaveLength(1);
		expect(originals[0]).toMatchObject({
			name: MV,
			state: "kept",
			canGoBack: true,
			canDelete: true,
		});

		await expect(
			t.caller.machines.originalDelete({
				uuid: m.uuid as never,
				opId: OP(),
			}),
		).rejects.toThrow(CONFIRM_MESSAGE);
		await expect(
			t.caller.machines.moveBack({ name: MV, opId: OP() }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		// nothing was done by the refusals
		expect(await m.src.volumes("neo-vms")).not.toEqual([]);
		expect(await m.dst.get(MV)).not.toBeNull();

		await t.confirm();
		const back = await t.caller.machines.moveBack({ name: MV, opId: OP() });
		const view = await finished(m.rig.jobs, back.jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(await t.caller.machines.originals()).toEqual([]);
		expect(t.actions()).toContain("machine.moveback");
	});

	test("deleting the original removes its disks, and the machine on the other box stays", async () => {
		const t = await setup();
		const { jobId } = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		await finished(m.rig.jobs, jobId);
		await t.confirm();
		await t.caller.machines.originalDelete({
			uuid: m.uuid as never,
			opId: OP(),
		});
		expect((await m.src.volumes("neo-vms")).map((v) => v.name)).toEqual([]);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await t.caller.machines.originals()).toEqual([]);
		expect(t.actions()).toContain("machine.original.delete");
	});

	test("deleting the moved machine is noted on its move, before the box is asked", async () => {
		const t = await setup();
		const { jobId } = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		await finished(m.rig.jobs, jobId);
		await t.confirm();
		m.dst.deleteMachine = () =>
			Promise.reject(new NeoError("UNAVAILABLE", "box 2 is offline"));
		await expect(
			t.caller.machines.delete({ name: MV, deleteDisks: true, opId: OP() }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(m.rig.machines.originals.facts(m.uuid)?.copyGone).toBe(true);
	});

	test("going back without an original is NOT_FOUND", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t.caller.machines.moveBack({ name: MV, opId: OP() }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("settling a move that cannot finish by itself", () => {
	test("the plan reads only; settling needs the password, deletes nothing and is audited", async () => {
		const t = await setup();
		const { jobId } = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		await finished(m.rig.jobs, jobId);
		// the copy is gone (the owner deleted it behind neod's back): the move cannot go back, and its row is all that is left
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.composite.list();

		// the recovery lists it as stuck (only such a move is settled)
		m.startDeps.stuck = () => true;

		const plan = await t.caller.machines.moveSettlePlan({
			uuid: m.uuid as never,
		});
		const choice = plan.choices[0];
		expect(choice?.id).toBe("define-original");
		expect(choice?.will).toMatch(/defines it there again/);
		expect(plan.facts).toHaveLength(2);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		const run = {
			uuid: m.uuid as never,
			choice: "define-original",
			seen: plan.seen,
		};

		await expect(
			t.caller.machines.moveSettle({ ...run, opId: OP() }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();

		await t.confirm();
		const done = await t.caller.machines.moveSettle({ ...run, opId: OP() });
		expect(done.message).toBe(choice?.will);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		// M-3: the attempt with the choice, then what was done
		expect(t.actions()).toEqual(
			expect.arrayContaining([
				"machine.move.settle choice=define-original",
				"machine.move.settle choice=define-original done",
			]),
		);
		const rows = t
			.rows()
			.filter((r) => r.action.startsWith("machine.move.settle"));
		expect(rows.at(-1)?.detail).toMatchObject({
			uuid: m.uuid,
			will: choice?.will,
		});
	});

	test("a refused settle is audited too, with the reason", async () => {
		const t = await setup();
		await t.confirm();
		const { jobId } = await t.caller.machines.move({
			name: MV,
			to: m.dstBox,
			backup: false,
			opId: OP(),
		});
		await finished(m.rig.jobs, jobId);
		await expect(
			t.caller.machines.moveSettle({
				uuid: m.uuid as never,
				choice: "forget",
				seen: "0000000000000000",
				opId: OP(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(t.actions()).toEqual(
			expect.arrayContaining([
				"machine.move.settle choice=forget",
				"machine.move.settle choice=forget failed",
			]),
		);
		const last = t
			.rows()
			.filter((r) => r.action.startsWith("machine.move.settle"))
			.at(-1);
		expect(last?.detail).toMatchObject({ uuid: m.uuid, code: "CONFLICT" });
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});
});
