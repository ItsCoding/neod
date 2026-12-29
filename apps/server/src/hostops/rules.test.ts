import { describe, expect, test } from "vitest";
import { type PowerSituation, powerRules } from "./rules.js";

const base: PowerSituation = {
	action: "poweroff",
	own: true,
	name: "neo-host",
	network: "lan",
	address: "192.168.1.31",
	virtual: false,
	canWake: false,
	lock: null,
	unlockProblem: null,
	boxEncrypted: false,
	othersOn: [],
};
const lock = {
	node: null,
	sshPort: 2222,
	page: "https://neo.example.com",
	recoveryUnseen: false,
};
const rules = (over: Partial<PowerSituation>) =>
	powerRules({ ...base, ...over });
const acks = (over: Partial<PowerSituation>) =>
	rules(over).needs.map((need) => need.ack);
const text = (over: Partial<PowerSituation>) =>
	rules(over)
		.notes.map((note) => note.text)
		.join("\n");

describe("where the owner is", () => {
	test("at home nothing has to be ticked", () => {
		for (const action of ["reboot", "poweroff"] as const) {
			expect(acks({ action })).toEqual([]);
			expect(rules({ action }).notes[0]?.tone).toBe("info");
		}
		expect(text({})).toContain("press the power button at this server");
		expect(text({ virtual: true })).toContain("from its hypervisor");
	});

	test("how long a restart takes, and what neod or the box waits for after it", () => {
		const first = (over: Partial<PowerSituation>) =>
			rules({ action: "reboot", ...over }).notes[0]?.text;
		const two = { own: false, name: "box-2" };
		expect(first({ lock })).toBe(
			"The restart takes about 2 minutes. After that neod is back only when the password of the system disk has been typed.",
		);
		expect(first({ ...two, boxEncrypted: true })).toBe(
			"The restart takes about 2 minutes. After that box-2 answers only when the password of its system disk has been typed.",
		);
		expect(first({ ...two, boxEncrypted: null })).toBe(
			"box-2 is back in about 2 minutes, unless its system disk waits for a password.",
		);
		expect(first({})).toBe(
			"neod is back in about 2 minutes. This page reconnects by itself.",
		);
		expect(first({ ...two, boxEncrypted: false })).toBe(
			"box-2 is back in about 2 minutes. This page shows when it answers again.",
		);
	});

	test("an address of the home network does not prove it, and that is said in one sentence", () => {
		const said = rules({}).assumed;
		expect(said).toContain("192.168.1.31");
		expect(said).toContain("neod takes you to be at home");
		expect(said?.match(/\.(?:\s|$)/g)).toHaveLength(1);
		expect(rules({ own: false, name: "box-2" }).assumed).toContain("box-2");
		for (const network of ["tailscale", "internet"] as const)
			expect(rules({ network }).assumed).toBeNull();
	});

	test("an encrypted server: the warning about its password is there from everywhere, for both", () => {
		for (const action of ["reboot", "poweroff"] as const)
			for (const network of ["lan", "tailscale", "internet"] as const)
				for (const node of [null, "neo-unlock"])
					for (const over of [
						{ lock: { ...lock, node } },
						{ own: false, name: "box-2", boxEncrypted: true },
					]) {
						const warning = rules({ action, network, ...over }).notes.find(
							(note) => /waits for the password/.test(note.text),
						);
						expect(["warn", "danger"]).toContain(warning?.tone);
					}
		expect(text({ lock })).toContain("From elsewhere it cannot be unlocked.");
		expect(text({ lock: { ...lock, node: "neo-unlock" } })).toContain(
			"From elsewhere: only through the Tailscale device neo-unlock.",
		);
	});

	test("switching off from afar needs somebody there, and says from where and which address", () => {
		for (const network of ["tailscale", "internet"] as const) {
			const out = rules({ network, address: "192.168.1.30" });
			expect(out.notes[0]).toMatchObject({
				tone: "danger",
				text: expect.stringContaining("192.168.1.30"),
			});
			expect(out.needs.map((n) => n.ack)).toEqual(["at-host"]);
		}
	});

	test("a restart from afar is a warning without a tick", () => {
		const out = rules({ action: "reboot", network: "tailscale" });
		expect(out.notes[0]?.tone).toBe("warn");
		expect(out.needs).toEqual([]);
	});

	test("wake over the network is only named for a box that has it", () => {
		expect(text({ network: "tailscale" })).not.toMatch(/wake/);
		expect(
			rules({ own: false, network: "tailscale", canWake: true }).needs[0]?.text,
		).toContain("wakes over the network");
	});
});

describe("a server that asks for its password at the start", () => {
	test("at home: the ways to type it, no tick", () => {
		expect(acks({ action: "reboot", lock })).toEqual([]);
		expect(text({ action: "reboot", lock })).toContain(
			"open https://neo.example.com, or use ssh on port 2222, or use its own screen",
		);
		expect(
			text({ action: "reboot", lock: { ...lock, sshPort: null } }),
		).not.toContain("ssh");
	});

	test("from Tailscale with the unlock device: the password at hand; without it: somebody at home", () => {
		const from = { action: "reboot", network: "tailscale" } as const;
		expect(
			acks({ ...from, lock: { ...lock, node: "neo-host-unlock" } }),
		).toEqual(["password"]);
		expect(
			text({ ...from, lock: { ...lock, node: "neo-host-unlock" } }),
		).toContain("neo-host-unlock");
		expect(acks({ ...from, lock })).toEqual(["unlock-at-host"]);
	});

	test("from the Internet: refused, both ways", () => {
		for (const action of ["reboot", "poweroff"] as const)
			expect(rules({ action, network: "internet", lock }).refused).toHaveLength(
				1,
			);
	});

	test("a recovery key nobody has confirmed is a warning, no block", () => {
		const out = rules({ lock: { ...lock, recoveryUnseen: true } });
		expect(out.refused).toEqual([]);
		expect(out.notes.at(-1)?.text).toContain("recovery key");
	});
});

describe("an unlock environment that is not in order", () => {
	const unlockProblem = "The unlock environment is incomplete";
	test("no restart anywhere", () => {
		for (const network of ["lan", "tailscale", "internet"] as const)
			expect(
				rules({ action: "reboot", network, unlockProblem }).refused,
			).toEqual([unlockProblem]);
	});
	test("switched off only at home, with a keyboard at hand", () => {
		expect(acks({ unlockProblem })).toEqual(["keyboard"]);
		expect(rules({ unlockProblem }).refused).toEqual([]);
		expect(rules({ network: "tailscale", unlockProblem }).refused).toHaveLength(
			1,
		);
	});
});

describe("a second box", () => {
	const box = { own: false, name: "box-2", action: "reboot" } as const;
	test("its password is typed at its screen: a tick from afar, also when it is not known", () => {
		expect(acks({ ...box, boxEncrypted: true })).toEqual([]);
		expect(acks({ ...box, boxEncrypted: true, network: "tailscale" })).toEqual([
			"unlock-at-host",
		]);
		expect(acks({ ...box, boxEncrypted: null, network: "tailscale" })).toEqual([
			"unlock-at-host",
		]);
		expect(text({ ...box, boxEncrypted: null })).toContain("not known");
		expect(text({ ...box, boxEncrypted: false })).not.toContain("password");
	});
	test("goes on while this server is away", () => {
		expect(text({ action: "reboot", othersOn: ["box-2"] })).toMatch(
			/box-2 keeps running/,
		);
	});
});
