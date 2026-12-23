import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import {
	ADOPTION_REFUSALS,
	ADOPTION_VALID_MS,
	type AdoptionDeps,
	AdoptionService,
	type Candidate,
	MAX_OPEN_ADOPTIONS,
	MAX_WRONG_PROOFS,
	REFUSED_SAME_MACHINE_ID,
	REFUSED_SELF,
	SETUP_SCRIPT_PRINT_LIMIT,
	usableAddress,
} from "./adoption.js";
import {
	checkHmac,
	controlKeyName,
	hashSecret,
	readyHmac,
	terminalKeyName,
} from "./keys.js";
import type { PackedRelease } from "./release.js";
import { sha256Hex } from "./setup-script.js";
import { BoxStore } from "./store.js";

const RELEASE: PackedRelease = {
	file: "neo-0.0.0-abc1234-linux-amd64.tar.gz",
	path: "/opt/neo/packages/neo-0.0.0-abc1234-linux-amd64.tar.gz",
	sha256: "e".repeat(64),
	size: 1000,
	arch: "amd64",
};
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";
const MACHINE = "0123456789abcdef0123456789abcdef";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	vi.restoreAllMocks();
});

function rig(over: Partial<AdoptionDeps> = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const store = new BoxStore(db);
	const secrets = new SecretStore(db, Buffer.alloc(32, 9));
	let now = 1_000_000;
	const admitted: Candidate[] = [];
	/** A test that sets a promise here holds `admit` until it settles. */
	const hold: { current: Promise<void> | null } = { current: null };
	const deps: AdoptionDeps = {
		store,
		secrets,
		clock: () => now,
		panelBase: (origin) => origin ?? null,
		panelAddresses: async () => ["192.168.1.10"],
		release: async () => RELEASE,
		self: () => ({ machineId: "f".repeat(32), addresses: ["192.168.1.10"] }),
		admit: async (c) => {
			await hold.current;
			admitted.push(c);
			store.insert({
				id: c.id,
				name: c.name,
				color: c.color,
				address: c.address,
				port: c.port,
				hostKey: c.hostKey,
				machineId: c.machineId,
				mac: null,
				release: null,
				terminalEnabled: true,
				createdAt: now,
				lastSeenAt: null,
			});
		},
		...over,
	};
	const service = new AdoptionService(deps);
	return {
		db,
		store,
		secrets,
		service,
		admitted,
		hold,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const ORIGIN = "https://192.168.1.10";

/** The secret is the last word of the command. */
const secretOf = (command: string): string => command.split(" ").pop() ?? "";

function proof(
	secret: string,
	over: Partial<{ machineId: string; port: number; hostKey: string }> = {},
) {
	const body = { machineId: MACHINE, port: 22, hostKey: HOST_KEY, ...over };
	return { ...body, hmac: readyHmac(hashSecret(secret), body) };
}

describe("start", () => {
	test("gives a command whose script checksum is the script's, and one secret", async () => {
		const { service, store } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		expect(r.id).toMatch(/^box-[0-9a-f]{8}$/);
		expect(r.expiresAt).toBe(1_000_000 + ADOPTION_VALID_MS);
		const row = store.adoption(r.id);
		expect(r.command).toContain(
			`echo '${sha256Hex(row?.script ?? "")}  neo-setup.sh'`,
		);
		expect(secretOf(r.command)).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.secretHash).toBe(hashSecret(secretOf(r.command)));
		expect(service.state(r.id)).toBe("waiting");
	});

	test("the script passes the Docker ranges of this server to the new box", async () => {
		const { service, store } = rig({
			dockerRanges: () => ({ proxy: "10.211.0.0/16" }),
		});
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		expect(store.adoption(r.id)?.script).toContain(
			"DOCKER_FLAGS=' --docker-proxy-subnet 10.211.0.0/16'",
		);
	});

	test("a changed script no longer matches the checksum in the command", async () => {
		const { service, store } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const text = service.script(r.id);
		const sum = /echo '([0-9a-f]{64}) /.exec(r.command)?.[1];
		expect(sha256Hex(text)).toBe(sum);
		expect(sha256Hex(text.replace("--role worker", "--role panel"))).not.toBe(
			sum,
		);
		expect(store.adoption(r.id)?.script).toBe(text);
	});

	test("the secret is nowhere but in the command: not in the database, the script, the keys or an error", async () => {
		const { service, db, store } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const secret = secretOf(r.command);
		const dump = JSON.stringify([
			db.$client.prepare("select * from box_adoption").all(),
			db.$client.prepare("select * from sealed_secret").all(),
		]);
		expect(dump).not.toContain(secret);
		expect(service.script(r.id)).not.toContain(secret);
		const seen: string[] = [];
		for (const spy of [
			vi.spyOn(console, "log"),
			vi.spyOn(console, "error"),
			vi.spyOn(console, "warn"),
			vi.spyOn(process.stdout, "write"),
			vi.spyOn(process.stderr, "write"),
		])
			spy.mockImplementation((...args: unknown[]) => {
				seen.push(args.map(String).join(" "));
				return true;
			});
		const errors: string[] = [];
		const attempt = async (fn: () => unknown) => {
			try {
				await fn();
			} catch (e) {
				errors.push((e as Error).message);
			}
		};
		await attempt(() =>
			service.ready(
				r.id,
				{ ...proof(secret), hmac: "0".repeat(64) },
				"192.168.1.20",
			),
		);
		await attempt(() => service.ready(r.id, proof(secret), "127.0.0.1"));
		await attempt(() => service.ready(r.id, proof(secret), "192.168.1.20"));
		expect([...seen, ...errors].join("\n")).not.toContain(secret);
		expect([...seen, ...errors].join("\n")).not.toContain(hashSecret(secret));
		expect(JSON.stringify(store.adoptions())).not.toContain(secret);
	});

	test("two open adoptions are two secrets, two key pairs, and each opens only its own box", async () => {
		const { service, secrets, admitted } = rig();
		const a = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const b = await service.start({ name: "box-3", color: "red" }, ORIGIN);
		expect(a.id).not.toBe(b.id);
		expect(secretOf(a.command)).not.toBe(secretOf(b.command));
		expect(secrets.get(controlKeyName(a.id))?.reveal()).not.toBe(
			secrets.get(controlKeyName(b.id))?.reveal(),
		);
		// a's proof with b's secret is wrong
		await expect(
			service.ready(a.id, proof(secretOf(b.command)), "192.168.1.20"),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await service.ready(a.id, proof(secretOf(a.command)), "192.168.1.20");
		expect(admitted.map((c) => c.id)).toEqual([a.id]);
		expect(service.state(b.id)).toBe("waiting");
	});

	test("a name in use, an open setup of the same name, and too many open setups are refused", async () => {
		const { service, store } = rig();
		await service.start({ name: "Box-2", color: "teal" }, ORIGIN);
		await expect(
			service.start({ name: "box-2", color: "teal" }, ORIGIN),
		).rejects.toMatchObject({ code: "CONFLICT" });
		store.insert({
			id: "box-0000000f",
			name: "kitchen",
			color: "blue",
			address: "192.168.1.30",
			port: 22,
			hostKey: HOST_KEY,
			machineId: "1".repeat(32),
			mac: null,
			release: null,
			terminalEnabled: true,
			createdAt: 1,
			lastSeenAt: null,
		});
		await expect(
			service.start({ name: "KITCHEN", color: "teal" }, ORIGIN),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (let i = 1; i < MAX_OPEN_ADOPTIONS; i++)
			await service.start({ name: `extra-${i}`, color: "gray" }, ORIGIN);
		await expect(
			service.start({ name: "one-more", color: "gray" }, ORIGIN),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("without a release for this processor, without an address, or without a panel address nothing is offered", async () => {
		await expect(
			rig({ release: async () => null }).service.start(
				{ name: "b", color: "teal" },
				ORIGIN,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			rig({ panelAddresses: async () => [] }).service.start(
				{ name: "b", color: "teal" },
				ORIGIN,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const r = rig({ panelBase: () => null });
		await expect(
			r.service.start({ name: "b", color: "teal" }, undefined),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(r.store.adoptions()).toEqual([]);
	});
});

describe("the routes' side", () => {
	test("the script of an open adoption moves it to installing; unknown, used and expired ones are one NOT_FOUND", async () => {
		const { service, advance } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		service.script(r.id);
		expect(service.state(r.id)).toBe("installing");
		await expect(
			Promise.resolve().then(() => service.script("box-00000000")),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		advance(ADOPTION_VALID_MS + 1);
		expect(() => service.script(r.id)).toThrowError(/not open/);
		await expect(service.releaseFile(r.id)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(service.state(r.id)).toBe("expired");
	});

	test("the release is given only while the release is the one the script names", async () => {
		let current: PackedRelease | null = RELEASE;
		const { service } = rig({ release: async () => current });
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		await expect(service.releaseFile(r.id)).resolves.toEqual(RELEASE);
		current = { ...RELEASE, sha256: "a".repeat(64) };
		await expect(service.releaseFile(r.id)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		current = null;
		await expect(service.releaseFile(r.id)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});
});

describe("ready", () => {
	test("a good proof stores the box and ends the adoption as done; the keys stay with the box", async () => {
		const { service, secrets, store, admitted } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		await service.ready(r.id, proof(secretOf(r.command)), "192.168.1.20");
		expect(admitted).toEqual([
			{
				id: r.id,
				name: "box-2",
				color: "teal",
				address: "192.168.1.20",
				port: 22,
				hostKey: HOST_KEY,
				machineId: MACHINE,
			},
		]);
		expect(service.state(r.id)).toBe("done");
		expect(store.get(r.id)).toMatchObject({ name: "box-2", color: "teal" });
		expect(secrets.has(controlKeyName(r.id))).toBe(true);
		expect(secrets.has(terminalKeyName(r.id))).toBe(true);
	});

	test("a second ready finds the adoption closed, even with a good proof", async () => {
		const { service, admitted } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const secret = secretOf(r.command);
		await service.ready(r.id, proof(secret), "192.168.1.20");
		await expect(
			service.ready(r.id, proof(secret), "192.168.1.20"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(admitted).toHaveLength(1);
	});

	test("two at once: only one gets through", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { service, admitted } = rig({
			admit: async (c) => {
				await gate;
				admitted.push(c);
			},
		});
		const admittedHere: Candidate[] = [];
		void admittedHere;
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const secret = secretOf(r.command);
		const first = service.ready(r.id, proof(secret), "192.168.1.20");
		await expect(
			service.ready(r.id, proof(secret), "192.168.1.20"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		release();
		await first;
	});

	test("a wrong proof is refused with one phrase; the fifth ends the adoption and deletes its keys", async () => {
		const { service, secrets } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		for (let i = 1; i < MAX_WRONG_PROOFS; i++)
			await expect(
				service.ready(r.id, { ...proof("0".repeat(64)) }, "192.168.1.20"),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: "That proof is not right",
			});
		expect(service.state(r.id)).toBe("waiting");
		await expect(
			service.ready(r.id, { ...proof("0".repeat(64)) }, "192.168.1.20"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(service.state(r.id)).toEqual({
			failed: "The box sent a wrong proof too many times",
		});
		expect(secrets.has(controlKeyName(r.id))).toBe(false);
		// even the right proof finds it closed now
		await expect(
			service.ready(r.id, proof(secretOf(r.command)), "192.168.1.20"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a proof over other values than the ones sent is wrong", async () => {
		const { service } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const good = proof(secretOf(r.command));
		await expect(
			service.ready(r.id, { ...good, port: 2222 }, "192.168.1.20"),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			service.ready(
				r.id,
				{ ...good, hostKey: HOST_KEY.replace("OZ3", "XZ3") },
				"192.168.1.20",
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("an adoption that ran out takes no proof", async () => {
		const { service, advance } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		advance(ADOPTION_VALID_MS + 1);
		await expect(
			service.ready(r.id, proof(secretOf(r.command)), "192.168.1.20"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	describe("refusals end the adoption with their reason", () => {
		test("this very computer, by machine id and by address", async () => {
			const a = rig();
			const r = await a.service.start({ name: "box-2", color: "teal" }, ORIGIN);
			await expect(
				a.service.ready(
					r.id,
					proof(secretOf(r.command), { machineId: "f".repeat(32) }),
					"192.168.1.20",
				),
			).rejects.toMatchObject({ message: REFUSED_SAME_MACHINE_ID });
			const b = rig();
			const s = await b.service.start({ name: "box-2", color: "teal" }, ORIGIN);
			await expect(
				b.service.ready(s.id, proof(secretOf(s.command)), "192.168.1.10"),
			).rejects.toMatchObject({ message: REFUSED_SELF });
			expect(b.service.state(s.id)).toMatchObject({
				failed: expect.any(String),
			});
			expect(b.admitted).toEqual([]);
		});

		test("a box that is already added", async () => {
			const { service, store } = rig();
			store.insert({
				id: "box-0000000f",
				name: "kitchen",
				color: "blue",
				address: "192.168.1.30",
				port: 22,
				hostKey: HOST_KEY,
				machineId: MACHINE,
				mac: null,
				release: null,
				terminalEnabled: true,
				createdAt: 1,
				lastSeenAt: null,
			});
			const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
			await expect(
				service.ready(r.id, proof(secretOf(r.command)), "192.168.1.20"),
			).rejects.toMatchObject({
				message: "That computer is already added as a box",
			});
			expect(service.state(r.id)).toEqual({
				failed: "That computer is already added as a box",
			});
		});

		test("an address neod cannot connect to (loopback, none)", async () => {
			for (const from of [
				"127.0.0.1",
				"::1",
				undefined,
				"not an address",
				"169.254.1.1",
			]) {
				const { service } = rig();
				const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
				await expect(
					service.ready(r.id, proof(secretOf(r.command)), from),
				).rejects.toMatchObject({ code: "CONFLICT" });
			}
		});

		test("a host key neod cannot pin", async () => {
			const { service } = rig();
			const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
			await expect(
				service.ready(
					r.id,
					proof(secretOf(r.command), { hostKey: "ssh-rsa AAAA" }),
					"192.168.1.20",
				),
			).rejects.toMatchObject({ code: "CONFLICT" });
		});

		test("a failed connection says its reason, and the keys are deleted; a plain Error says nothing of itself", async () => {
			const { service, secrets } = rig({
				admit: async () => {
					throw new Error("secret detail from deep inside");
				},
			});
			const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
			await expect(
				service.ready(r.id, proof(secretOf(r.command)), "192.168.1.20"),
			).rejects.toMatchObject({
				message: "neod could not connect to the new box",
			});
			expect(secrets.has(controlKeyName(r.id))).toBe(false);
			expect(JSON.stringify(service.state(r.id))).not.toContain("deep inside");
		});
	});
});

describe("check", () => {
	const asked = (secret: string, machineId = MACHINE) => ({
		machineId,
		hmac: checkHmac(hashSecret(secret), { machineId }),
	});

	test("answers for a computer that is new, and changes nothing", async () => {
		const { service, store, secrets, admitted } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		expect(() => service.check(r.id, asked(secretOf(r.command)))).not.toThrow();
		expect(service.state(r.id)).toBe("waiting");
		expect(store.get(r.id)).toBeUndefined();
		expect(secrets.has(controlKeyName(r.id))).toBe(true);
		expect(admitted).toEqual([]);
		// the offer is still good for ready
		await service.ready(r.id, proof(secretOf(r.command)), "192.168.1.20");
		expect(service.state(r.id)).toBe("done");
	});

	test("refuses a computer that is a box already, without ending the offer or touching any key", async () => {
		const { service, store, secrets } = rig();
		store.insert({
			id: "box-0000000f",
			name: "kitchen",
			color: "blue",
			address: "192.168.1.30",
			port: 22,
			hostKey: HOST_KEY,
			machineId: MACHINE,
			mac: null,
			release: null,
			terminalEnabled: true,
			createdAt: 1,
			lastSeenAt: null,
		});
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		expect(() => service.check(r.id, asked(secretOf(r.command)))).toThrowError(
			/already added as a box/,
		);
		expect(service.state(r.id)).toBe("waiting");
		expect(secrets.has(controlKeyName(r.id))).toBe(true);
		// another computer may still use the command
		expect(() =>
			service.check(r.id, asked(secretOf(r.command), "1".repeat(32))),
		).not.toThrow();
	});

	test("refuses the computer neod runs on", async () => {
		const { service } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		expect(() =>
			service.check(r.id, asked(secretOf(r.command), "f".repeat(32))),
		).toThrowError(/same machine id/);
	});

	test("a copy with the machine id of box 1 is refused with words that say how to give it its own id", async () => {
		const { service } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		let message = "";
		try {
			service.check(r.id, asked(secretOf(r.command), "f".repeat(32)));
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toBe(REFUSED_SAME_MACHINE_ID);
		expect(message).toContain("same machine id");
		expect(message).toContain("cloned virtual machine");
		expect(message).toContain(
			"sudo rm -f /etc/machine-id /var/lib/dbus/machine-id && sudo systemd-machine-id-setup",
		);
		expect(message).toContain("run the add command again");
		expect(message.length).toBeLessThanOrEqual(270);
		// printed as it comes by the setup script: nothing that needs escaping in JSON
		expect(message).not.toMatch(/["\\]/);
		// the offer stays open for the right computer
		expect(service.state(r.id)).toBe("waiting");
	});

	test("every refusal fits what the setup script prints of the panel's reply", () => {
		expect(ADOPTION_REFUSALS).toContain(REFUSED_SAME_MACHINE_ID);
		expect(ADOPTION_REFUSALS).toContain(REFUSED_SELF);
		for (const message of ADOPTION_REFUSALS) {
			// the reply as the panel sends it: {"error":"..."}; the script cuts it at the limit
			const reply = JSON.stringify({ error: message });
			expect(reply.length, message).toBeLessThanOrEqual(
				SETUP_SCRIPT_PRINT_LIMIT,
			);
		}
	});

	test("a wrong proof, or the proof of ready, is refused and counted with the others; the fifth ends the offer", async () => {
		const { service } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const secret = secretOf(r.command);
		expect(() =>
			service.check(r.id, { machineId: MACHINE, hmac: proof(secret).hmac }),
		).toThrowError(/proof is not right/);
		for (let i = 1; i < MAX_WRONG_PROOFS - 1; i++)
			expect(() =>
				service.check(r.id, { machineId: MACHINE, hmac: "0".repeat(64) }),
			).toThrowError(/proof is not right/);
		// the fifth wrong one is a wrong proof of ready: it ends the offer
		await expect(
			service.ready(r.id, { ...proof(secret), port: 23 }, "192.168.1.20"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(() => service.check(r.id, asked(secret))).toThrowError(/not open/);
		expect(service.state(r.id)).toMatchObject({ failed: expect.any(String) });
	});

	test("an offer that is not open is the one NOT_FOUND", async () => {
		const { service, advance } = rig();
		const r = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		advance(ADOPTION_VALID_MS + 1);
		expect(() => service.check(r.id, asked(secretOf(r.command)))).toThrowError(
			/not open/,
		);
	});
});

describe("cancel and sweep", () => {
	test("cancel while ready is connecting keeps the keys of the box that admit then stores", async () => {
		let release: () => void = () => {};
		const { service, secrets, store, hold } = rig();
		hold.current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const a = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		const finishing = service.ready(
			a.id,
			proof(secretOf(a.command)),
			"192.168.1.20",
		);
		expect(service.state(a.id)).toBe("connecting");
		// the owner (or a second tab) cancels while box 1 waits for the hello
		service.cancel(a.id);
		expect(secrets.has(controlKeyName(a.id))).toBe(true);
		expect(secrets.has(terminalKeyName(a.id))).toBe(true);
		expect(store.adoption(a.id)).toBeDefined();
		release();
		await finishing;
		expect(service.state(a.id)).toBe("done");
		expect(store.get(a.id)).toMatchObject({ name: "box-2" });
		expect(secrets.has(controlKeyName(a.id))).toBe(true);
		expect(secrets.has(terminalKeyName(a.id))).toBe(true);
	});

	test("cancel removes the offer and its keys; a box that is done is left alone", async () => {
		const { service, secrets, store } = rig();
		const a = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		service.cancel(a.id);
		expect(store.adoption(a.id)).toBeUndefined();
		expect(secrets.has(controlKeyName(a.id))).toBe(false);
		expect(() => service.state(a.id)).toThrowError(/no such setup/);
		const b = await service.start({ name: "box-3", color: "teal" }, ORIGIN);
		await service.ready(b.id, proof(secretOf(b.command)), "192.168.1.20");
		service.cancel(b.id);
		expect(secrets.has(controlKeyName(b.id))).toBe(true);
		expect(service.state(b.id)).toBe("done");
	});

	test("the keys of a stored box are kept even when its offer never got to done (a crash between the two writes)", async () => {
		const { service, secrets, store, advance } = rig();
		const a = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		store.insert({
			id: a.id,
			name: "box-2",
			color: "teal",
			address: "192.168.1.20",
			port: 22,
			hostKey: HOST_KEY,
			machineId: MACHINE,
			mac: null,
			release: null,
			terminalEnabled: true,
			createdAt: 1,
			lastSeenAt: null,
		});
		advance(ADOPTION_VALID_MS + 1);
		service.sweep();
		service.cancel(a.id);
		expect(secrets.has(controlKeyName(a.id))).toBe(true);
		expect(secrets.has(terminalKeyName(a.id))).toBe(true);
	});

	test("an offer that ran out loses its keys at the next sweep", async () => {
		const { service, secrets, advance } = rig();
		const a = await service.start({ name: "box-2", color: "teal" }, ORIGIN);
		advance(ADOPTION_VALID_MS + 1);
		service.sweep();
		expect(secrets.has(controlKeyName(a.id))).toBe(false);
		expect(service.state(a.id)).toBe("expired");
	});
});

describe("usableAddress", () => {
	test.each([
		["192.168.1.20", "192.168.1.20"],
		["::ffff:192.168.1.20", "192.168.1.20"],
		["fd00::20", "fd00::20"],
		["127.0.0.1", null],
		["::1", null],
		["fe80::1", null],
		["0.0.0.0", null],
		["224.0.0.1", null],
		["nope", null],
		[undefined, null],
	])("%s", (raw, want) => {
		expect(usableAddress(raw)).toBe(want);
	});
});
