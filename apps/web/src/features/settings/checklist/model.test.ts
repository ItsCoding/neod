import type { ChecklistId } from "@neo/shared";
import { CHECKLIST_IDS, CHECKLIST_ITEMS } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	backupsFact,
	buildChecklist,
	cloudflareFact,
	type Fact,
	namesFact,
	nasFact,
	pendingCount,
	progress,
	pushFact,
	type Read,
	secondFactorFact,
	securityFact,
	tailscaleFact,
} from "./model";
import { landingOf } from "./use-checklist";

const got = <T>(data: T): Read<T> => ({ data, isError: false });
const failed: Read<never> = { data: undefined, isError: true };
const waiting: Read<never> = { data: undefined, isError: false };
const off: Read<never> = "off";

const apt = (enabled: boolean, installed = true) =>
	got({ securityUpdates: { enabled, installed } });
const auto = (mode: "off" | "notify" | "auto", hostScope = "security") =>
	got({
		items: [
			{ kind: "stack", effective: { mode: "auto", hostScope: null } },
			{ kind: "host", effective: { mode, hostScope } },
		],
	});

describe("what is done is what was checked", () => {
	it("security updates: the apt switch or the server's own auto-update", () => {
		expect(securityFact(apt(true), auto("notify"))).toEqual({
			state: "done",
			detail: "Debian installs security updates by itself",
		});
		expect(securityFact(apt(false), auto("auto"))).toEqual({
			state: "done",
			detail: "Security updates are installed automatically",
		});
		expect(securityFact(apt(false), auto("auto", "all"))).toEqual({
			state: "done",
			detail: "All updates are installed automatically",
		});
		expect(securityFact(apt(false), auto("notify"))).toEqual({ state: "todo" });
		// a stack that updates itself says nothing of the server
		expect(securityFact(apt(false), got({ items: [] }))).toEqual({
			state: "todo",
		});
		// one source that says yes is enough; else one that cannot be asked means unknown
		expect(securityFact(apt(true), failed).state).toBe("done");
		expect(securityFact(apt(false), failed)).toEqual({ state: "error" });
		expect(securityFact(failed, auto("notify"))).toEqual({ state: "error" });
		expect(securityFact(apt(false), waiting)).toEqual({ state: "loading" });
		expect(securityFact(off, off)).toEqual({ state: "unavailable" });
		// switched on in apt's configuration, with the package gone: nothing installs anything
		expect(securityFact(apt(true, false), auto("notify"))).toEqual({
			state: "todo",
		});
		expect(securityFact(apt(true, false), failed).state).toBe("error");
	});

	it("HTTPS names: set and with a certificate that is valid now", () => {
		const gateway = (state: string, names: unknown = { base: "x" }) =>
			got({
				names,
				panelUrl: "https://neo.example.com",
				certificate: { state },
			});
		for (const state of ["valid", "expiring"])
			expect(namesFact(gateway(state))).toEqual({
				state: "done",
				detail: "neo.example.com, with a valid certificate",
			});
		for (const state of ["none", "pending", "failed"])
			expect(namesFact(gateway(state)).state).toBe("todo");
		expect(namesFact(gateway("valid", null)).state).toBe("todo");
		expect(namesFact(failed)).toEqual({ state: "error" });
		expect(namesFact(off)).toEqual({ state: "unavailable" });
	});

	it("Tailscale: running, and left out where it is not installed", () => {
		const status = (installed: boolean, backend: string) =>
			got({ installed, backend, dnsName: "neo-host.example-tailnet.ts.net" });
		expect(tailscaleFact(status(true, "running"))).toEqual({
			state: "done",
			detail: "Connected as neo-host.example-tailnet.ts.net",
		});
		expect(tailscaleFact(status(true, "needs-login")).state).toBe("todo");
		expect(tailscaleFact(status(true, "stopped")).state).toBe("todo");
		expect(tailscaleFact(status(false, "unknown")).state).toBe("unavailable");
		expect(tailscaleFact(failed).state).toBe("error");
	});

	it("alerts: done only where a message could go out now", () => {
		const relay = { user: "", passwordSet: false };
		const account = { user: "neo", passwordSet: true };
		const view = (
			smtp: typeof relay | null,
			reachable: number,
			stored = reachable,
		) =>
			got({
				smtp,
				push: {
					reachable,
					devices: Array.from({ length: stored }, () => ({})),
				},
			});
		expect(pushFact(view(null, 0)).state).toBe("todo");
		for (const smtp of [relay, account])
			expect(pushFact(view(smtp, 0))).toEqual({
				state: "done",
				detail: "E-mail is set up",
			});
		// a user whose password is not stored cannot send
		expect(pushFact(view({ ...account, passwordSet: false }, 0)).state).toBe(
			"todo",
		);
		// subscriptions of devices that are signed out get nothing
		expect(pushFact(view(null, 0, 2)).state).toBe("todo");
		expect(pushFact(view(null, 1, 3))).toEqual({
			state: "done",
			detail: "Push to 1 device",
		});
		expect(pushFact(view(relay, 2))).toEqual({
			state: "done",
			detail: "E-mail is set up, push to 2 devices",
		});
		expect(pushFact(failed).state).toBe("error");
	});

	it("second proof: an authenticator or a passkey that works", () => {
		const totp = (enabled: boolean) => got({ enabled });
		const keys = (works: boolean) => got({ passkeys: [{ works }] });
		expect(secondFactorFact(totp(true), keys(false))).toEqual({
			state: "done",
			detail: "The authenticator app is on",
		});
		expect(secondFactorFact(totp(false), keys(true))).toEqual({
			state: "done",
			detail: "A passkey is set up",
		});
		// a passkey of another name does not work, and does not count
		expect(secondFactorFact(totp(false), keys(false)).state).toBe("todo");
		expect(secondFactorFact(totp(false), failed).state).toBe("error");
		expect(secondFactorFact(failed, keys(true)).state).toBe("done");
		expect(secondFactorFact(waiting, keys(false)).state).toBe("loading");
	});

	it("Cloudflare: a good token and a tunnel, as stored: set up, not said to be connected", () => {
		const status = (valid: boolean, tunnel: string | null) =>
			got({
				configured: true,
				token: { valid },
				tunnel: tunnel === null ? null : { state: tunnel },
			});
		expect(cloudflareFact(status(true, "inactive"))).toEqual({
			state: "done",
			detail: "A tunnel is set up",
		});
		expect(cloudflareFact(status(true, "inactive")).state).toBe("done");
		expect(cloudflareFact(status(true, null)).state).toBe("todo");
		expect(cloudflareFact(status(false, "inactive")).state).toBe("todo");
		expect(cloudflareFact(off).state).toBe("unavailable");
	});

	it("NAS: a share that is mounted now", () => {
		const mounts = (...states: string[]) =>
			got(states.map((state) => ({ status: { state } })));
		expect(nasFact(mounts("failed", "mounted"))).toEqual({
			state: "done",
			detail: "1 share is mounted",
		});
		expect(nasFact(mounts("mounted", "mounted"))).toEqual({
			state: "done",
			detail: "2 shares are mounted",
		});
		expect(nasFact(mounts("failed")).state).toBe("todo");
		expect(nasFact(mounts()).state).toBe("todo");
		expect(nasFact(failed).state).toBe("error");
		// a share that mounts itself on first use is set up or not: nobody looked
		expect(
			nasFact(got([{ status: { state: "unmounted", onDemand: true } }])),
		).toEqual({ state: "error" });
		expect(nasFact(mounts("unmounted")).state).toBe("todo");
	});

	it("backups: ready only where their share is mounted now", () => {
		const summary = (
			state: string,
			lastCheckOk: boolean | null = null,
			counts = { protected: 1, incomplete: 0 },
		) => got({ repository: { state, share: "nas", lastCheckOk }, counts });
		const shares = (state: string, name = "nas") =>
			got([{ spec: { name }, status: { state } }]);
		expect(backupsFact(summary("ready"), shares("mounted"))).toEqual({
			state: "done",
			detail: "1 thing is backed up on a schedule",
		});
		expect(
			backupsFact(
				summary("ready", true, { protected: 2, incomplete: 1 }),
				shares("mounted"),
			),
		).toEqual({
			state: "done",
			detail: "3 things are backed up on a schedule",
		});
		// a place with nothing in it is half of the step
		expect(
			backupsFact(
				summary("ready", null, { protected: 0, incomplete: 0 }),
				shares("mounted"),
			),
		).toEqual({
			state: "todo",
			detail: "The place is ready, there is no current scheduled backup",
		});
		// stored as ready, and nothing looked at the share
		for (const mounts of [
			shares("unmounted"),
			shares("mounted", "other"),
			off,
			failed,
		])
			expect(backupsFact(summary("ready"), mounts)).toEqual({ state: "error" });
		expect(backupsFact(summary("ready"), waiting).state).toBe("loading");
		const noPlace = {
			state: "todo",
			detail: "The place for backups is not ready",
		};
		expect(backupsFact(summary("ready", false), shares("mounted"))).toEqual(
			noPlace,
		);
		for (const state of ["missing", "unreachable", "no-share"])
			expect(backupsFact(summary(state), shares("mounted"))).toEqual(noPlace);
		expect(backupsFact(off, shares("mounted")).state).toBe("unavailable");
	});
});

const facts = (
	over: Partial<Record<ChecklistId, Fact>> = {},
): Record<ChecklistId, Fact> =>
	Object.fromEntries(
		CHECKLIST_IDS.map((id) => [id, over[id] ?? { state: "todo" }]),
	) as Record<ChecklistId, Fact>;

describe("the list", () => {
	it("has five recommended steps and three more", () => {
		expect(CHECKLIST_ITEMS.map((i) => [i.id, i.tier])).toEqual([
			["security-updates", "recommended"],
			["names", "recommended"],
			["tailscale", "recommended"],
			["push", "recommended"],
			["second-factor", "recommended"],
			["cloudflare", "optional"],
			["nas", "optional"],
			["backups", "optional"],
		]);
	});

	it("leaves out what cannot be there, and marks what was skipped", () => {
		const items = buildChecklist(
			facts({
				names: { state: "unavailable" },
				push: { state: "done", detail: "E-mail is set up" },
			}),
			["tailscale", "push"],
		);
		expect(items.map((i) => i.id)).not.toContain("names");
		expect(items.find((i) => i.id === "tailscale")?.status).toBe("skipped");
		// done is done, whatever was said before
		expect(items.find((i) => i.id === "push")?.status).toBe("done");
	});

	it("counts the recommended steps, one that could not be checked among them as not done", () => {
		const items = buildChecklist(
			facts({
				"security-updates": { state: "done", detail: "" },
				names: { state: "error" },
				tailscale: { state: "todo" },
				push: { state: "todo" },
				"second-factor": { state: "loading" },
				nas: { state: "done", detail: "" },
			}),
			["push"],
		);
		expect(progress(items)).toEqual({ done: 1, open: 1, total: 5 });
		expect(pendingCount(items)).toBe(1);
	});

	it("reappears as a step once what was done is undone", () => {
		const done = buildChecklist(
			facts({ tailscale: { state: "done", detail: "" } }),
			[],
		);
		const again = buildChecklist(facts(), []);
		expect(progress(again).open).toBe(progress(done).open + 1);
	});
});

describe("where a wide window goes from /settings", () => {
	const items = (state: Fact) => buildChecklist(facts({ names: state }), []);

	it("goes to the first page once the list is hidden, whatever is open or still asked", () => {
		for (const state of [{ state: "todo" }, { state: "loading" }] as const)
			expect(landingOf({ hidden: true }, false, items(state))).toBe("first");
		expect(landingOf({ hidden: false }, false, items({ state: "todo" }))).toBe(
			"setup",
		);
	});
});
