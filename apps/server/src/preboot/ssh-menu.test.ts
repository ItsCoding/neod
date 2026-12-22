import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import type { OpenerClient } from "./console.js";
import { type MenuDeps, runSshMenu } from "./ssh-menu.js";

function fakeTty() {
	const input = new PassThrough();
	const feed = input.write.bind(input);
	const output = new PassThrough();
	let written = "";
	output.on("data", (d: Buffer) => {
		written += d.toString("utf8");
	});
	const tty = Object.assign(input, {
		write: (s: string) => output.write(s),
	}) as unknown as NodeJS.ReadableStream & NodeJS.WritableStream;
	return { tty, type: (s: string) => feed(s), out: () => written };
}

interface Rig {
	deps: MenuDeps;
	t: ReturnType<typeof fakeTty>;
	tries: { secret: string; source: string }[];
	errs: string[];
	outs: string[];
	shell: { calls: number };
	stash: { data: Buffer | null; removed: number };
	restored: Buffer[];
	restoreCode: { code: number };
	stdin: { data: Buffer | null };
	stdinIsTty: { on: boolean };
	state: { v: "locked" | "opening" | "opened" };
	answers: { result: string }[];
	mode: { v: "unlock" | "set-password" };
	passwords: { secret: string; source: string; code?: string }[];
	pwAnswers: { result: string; reason?: string }[];
}

function rig(
	command: string | undefined,
	env: Record<string, string> = {},
): Rig {
	const t = fakeTty();
	const r: Rig = {
		t,
		tries: [],
		errs: [],
		outs: [],
		shell: { calls: 0 },
		stash: { data: null, removed: 0 },
		restored: [],
		restoreCode: { code: 0 },
		stdin: { data: Buffer.from("encrypted-copy") },
		stdinIsTty: { on: false },
		state: { v: "locked" },
		answers: [{ result: "opened" }],
		mode: { v: "unlock" },
		passwords: [],
		pwAnswers: [{ result: "opened" }],
		deps: undefined as never,
	};
	const client: OpenerClient = {
		open: async (secret, source) => {
			r.tries.push({ secret, source });
			return (r.answers.shift() ?? { result: "error" }) as never;
		},
		status: async () => r.state.v,
		mode: async () => r.mode.v,
		setPassword: async (secret, source, code) => {
			r.passwords.push({ secret, source, ...(code !== undefined && { code }) });
			return (r.pwAnswers.shift() ?? { result: "error" }) as never;
		},
	};
	r.deps = {
		env: {
			...(command !== undefined && { SSH_ORIGINAL_COMMAND: command }),
			SSH_CONNECTION: "192.168.1.5 50000 192.168.1.2 2222",
			...env,
		},
		tty: t.tty,
		stdinIsTty: () => r.stdinIsTty.on,
		readStdin: async () => r.stdin.data,
		client,
		out: (s) => r.outs.push(s),
		err: (s) => r.errs.push(s),
		stash: {
			save: async (b) => {
				r.stash.data = b;
			},
			load: async () => r.stash.data,
			remove: async () => {
				r.stash.data = null;
				r.stash.removed++;
			},
		},
		restore: async (file) => {
			r.restored.push(file);
			return r.restoreCode.code;
		},
		execShell: async () => {
			r.shell.calls++;
			return 0;
		},
	};
	return r;
}

const tick = () => new Promise((res) => setTimeout(res, 5));

describe("the ssh menu", () => {
	test.each([undefined, "", "unlock"])(
		"%j asks for the password and sends it as ssh:<address>",
		async (cmd) => {
			const r = rig(cmd);
			const p = runSshMenu(r.deps);
			await tick();
			r.t.type("my-secret-password\n");
			expect(await p).toBe(0);
			expect(r.tries).toEqual([
				{ secret: "my-secret-password", source: "ssh:192.168.1.5" },
			]);
			expect(r.t.out()).not.toContain("my-secret-password");
			expect(r.errs.join()).not.toContain("my-secret-password");
		},
	);

	test("the address comes from SSH_CLIENT when SSH_CONNECTION is missing, and is `unknown` when it is not an address", async () => {
		const a = rig("unlock", {
			SSH_CONNECTION: "",
			SSH_CLIENT: "10.0.0.7 5 2222",
		});
		let p = runSshMenu(a.deps);
		await tick();
		a.t.type("a-secret-password\n");
		await p;
		expect(a.tries[0]?.source).toBe("ssh:10.0.0.7");
		const b = rig("unlock", { SSH_CONNECTION: "bad addr;rm 1 2 3" });
		p = runSshMenu(b.deps);
		await tick();
		b.t.type("a-secret-password\n");
		await p;
		expect(b.tries[0]?.source).toBe("ssh:unknown");
		const c = rig("unlock", { SSH_CONNECTION: "::ffff:192.168.1.9 1 2 3" });
		p = runSshMenu(c.deps);
		await tick();
		c.t.type("a-secret-password\n");
		await p;
		expect(c.tries[0]?.source).toBe("ssh:192.168.1.9");
	});

	test("a wrong password asks again; the end of input ends with a failure", async () => {
		const r = rig("unlock");
		r.answers = [{ result: "wrong" }];
		const p = runSshMenu(r.deps);
		await tick();
		r.t.type("not-the-password\n");
		await tick();
		r.t.tty.emit("end");
		expect(await p).toBe(1);
		expect(r.t.out()).toContain("Wrong password");
	});

	test.each(["locked", "opening", "opened"] as const)(
		"status prints %s",
		async (s) => {
			const r = rig("status");
			r.state.v = s;
			expect(await runSshMenu(r.deps)).toBe(0);
			expect(r.outs.join("")).toContain(s);
		},
	);

	test("shell runs only on the exact word", async () => {
		const r = rig("shell");
		expect(await runSshMenu(r.deps)).toBe(0);
		expect(r.shell.calls).toBe(1);
		expect(r.outs.join("")).toContain(
			"root shell in the unlock environment; type exit to return",
		);
		for (const cmd of [
			"shell ",
			" shell",
			"SHELL",
			"shell -c id",
			"shell; id",
			"sh",
		]) {
			const x = rig(cmd);
			expect(await runSshMenu(x.deps)).toBe(2);
			expect(x.shell.calls).toBe(0);
		}
	});

	test.each([undefined, "set-password"])(
		"%j in the set-password mode asks for the one-time code, then twice for the new password, and sends them once",
		async (cmd) => {
			const r = rig(cmd);
			r.mode.v = "set-password";
			const p = runSshMenu(r.deps);
			await tick();
			r.t.type("k7qm-2xrd\n");
			await tick();
			r.t.type("a-new-disk-password\n");
			await tick();
			r.t.type("a-new-disk-password\n");
			expect(await p).toBe(0);
			expect(r.passwords).toEqual([
				{
					secret: "a-new-disk-password",
					source: "ssh:192.168.1.5",
					code: "k7qm-2xrd",
				},
			]);
			expect(r.tries).toHaveLength(0);
			expect(r.t.out()).not.toContain("a-new-disk-password");
			expect(r.t.out()).not.toContain("k7qm-2xrd");
		},
	);

	test("set-password outside its mode, and unlock inside it, are refused with a hint", async () => {
		const a = rig("set-password");
		expect(await runSshMenu(a.deps)).toBe(2);
		expect(a.errs.join()).toContain("not waiting for a new disk password");
		const b = rig("unlock");
		b.mode.v = "set-password";
		expect(await runSshMenu(b.deps)).toBe(2);
		expect(b.errs.join()).toContain("set-password");
		expect(b.tries).toHaveLength(0);
		expect(b.passwords).toHaveLength(0);
	});

	test("anything else prints the usage and exits 2", async () => {
		for (const cmd of [
			"id",
			"cat /etc/passwd",
			"unlock now",
			"status extra",
			"../../bin/sh",
		]) {
			const r = rig(cmd);
			expect(await runSshMenu(r.deps)).toBe(2);
			expect(r.errs.join("\n")).toContain("usage");
			expect(r.tries).toHaveLength(0);
			expect(r.shell.calls).toBe(0);
		}
	});

	test("restore-header without a terminal keeps the copy and says what to run next", async () => {
		const r = rig("restore-header");
		expect(await runSshMenu(r.deps)).toBe(0);
		expect(r.stash.data?.toString()).toBe("encrypted-copy");
		expect(r.restored).toHaveLength(0);
		expect(r.outs.join("")).toContain("ssh -t");
	});

	test("a copy that is too large is refused and not kept", async () => {
		const r = rig("restore-header");
		r.stdin.data = null;
		expect(await runSshMenu(r.deps)).toBe(1);
		expect(r.stash.data).toBeNull();
	});

	test("restore-header with a terminal restores the kept copy and then forgets it", async () => {
		const r = rig("restore-header");
		r.stdinIsTty.on = true;
		r.stash.data = Buffer.from("kept-copy");
		expect(await runSshMenu(r.deps)).toBe(0);
		expect(r.restored[0]?.toString()).toBe("kept-copy");
		expect(r.stash.data).toBeNull();
	});

	test("a failed restore keeps the copy for another try", async () => {
		const r = rig("restore-header");
		r.stdinIsTty.on = true;
		r.stash.data = Buffer.from("kept-copy");
		r.restoreCode.code = 3;
		expect(await runSshMenu(r.deps)).toBe(3);
		expect(r.stash.data?.toString()).toBe("kept-copy");
	});

	test("restore-header with a terminal and no kept copy explains how to send one", async () => {
		const r = rig("restore-header");
		r.stdinIsTty.on = true;
		expect(await runSshMenu(r.deps)).toBe(1);
		expect(r.errs.join("\n")).toContain("restore-header <");
		expect(r.restored).toHaveLength(0);
	});
});
