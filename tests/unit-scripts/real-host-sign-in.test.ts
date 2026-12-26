import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../apps/server/src/db/migrate.js";
import { openDb } from "../../apps/server/src/db/open.js";
import {
	APPROVAL_BUSY,
	APPROVAL_TOO_SOON,
} from "../../packages/shared/src/signin.js";
import {
	type LoginSend,
	loginOnTarget,
	readCodeScript,
} from "../integration-real/vm-api.js";

// The sign-in of the real-host tests (tests/integration-real/vm-api.ts), as far as it runs without a dev target.

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

/** neod's database with this build's tables; `code()` runs what the helper runs in the target. */
function database() {
	const dir = mkdtempSync(join(tmpdir(), "neo-sign-in-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "neo.db");
	const db = openDb(path);
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const waiting = (
		code: string,
		createdAt: number,
		over: { state?: string; expiresAt?: number } = {},
	) =>
		db.$client
			.prepare(
				`insert into login_request (id, challenge_hash, ip_hash, ip, device_name, network, via, method, code, state, created_at, expires_at)
				 values (?, ?, 'x', '127.0.0.1', 'curl', 'lan', 'button', 'password', ?, ?, ?, ?)`,
			)
			.run(
				code,
				code,
				code,
				over.state ?? "waiting",
				createdAt,
				over.expiresAt ?? Date.now() + 60_000,
			);
	/** The one waiting browser of a release from before `login_request`. */
	const marked = (code: string) =>
		db.$client
			.prepare("insert into login_approval_mark (id, code) values (1, ?)")
			.run(code);
	const code = () => {
		const r = spawnSync(process.execPath, ["-e", readCodeScript(path)], {
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		return r.stdout.trim();
	};
	return { db, waiting, marked, code };
}

describe("the code of the browser that waits now", () => {
	test("is the newest of those that wait and have not run out", () => {
		const t = database();
		const now = Date.now();
		expect(t.code()).toBe("none");
		t.waiting("older2", now - 3000);
		t.waiting("newer2", now - 2000);
		t.waiting("ranout", now - 1000, { expiresAt: now - 500 });
		t.waiting("answrd", now, { state: "approved" });
		expect(t.code()).toBe("newer2");
	});

	test("is read where an earlier release keeps it, when there is no list of waiting browsers", () => {
		const t = database();
		t.db.$client.exec("drop table login_request");
		expect(t.code()).toBe("none");
		t.marked("abc234");
		expect(t.code()).toBe("abc234");
	});

	test("also after a rollback to an earlier release, which leaves the newer table behind", () => {
		const t = database();
		t.marked("abc234");
		expect(t.code()).toBe("abc234");
	});
});

describe("a sign-in neod does not take yet", () => {
	const session = {
		text: '{"result":{"data":{"csrfToken":"c1"}}}',
		headers: "set-cookie: neo_session=s1; Path=/",
	};
	const refused = (message: string) => ({
		text: JSON.stringify({ error: { message } }),
		headers: "",
	});
	/** `answers` in turn, the last one for good. */
	const login = (answers: Array<{ text: string; headers: string }>) => {
		const calls: string[] = [];
		const pauses: number[] = [];
		const send: LoginSend = (path) => {
			calls.push(path);
			return (
				answers[Math.min(calls.length, answers.length) - 1] ?? refused("none")
			);
		};
		const run = () =>
			loginOnTarget("pw", {
				send,
				expectApproval: false,
				pause: (ms) => pauses.push(ms),
			});
		return { calls, pauses, run };
	};

	test("is sent again after a pause, for the limit and for the taken place", () => {
		const t = login([
			refused(APPROVAL_TOO_SOON),
			refused(APPROVAL_BUSY),
			session,
		]);
		expect(t.run().cookie).toBe("neo_session=s1");
		expect(t.calls).toEqual(["auth.login", "auth.login", "auth.login"]);
		expect(t.pauses).toEqual([7500, 7500]);
	});

	test("is given up after 75 seconds, with what neod said", () => {
		const t = login([refused(APPROVAL_TOO_SOON)]);
		expect(t.run).toThrow(APPROVAL_TOO_SOON);
		expect(t.pauses.reduce((sum, ms) => sum + ms, 0)).toBe(75_000);
		expect(t.calls).toHaveLength(11);
	});

	test("any other refusal is not sent again", () => {
		const t = login([refused("Invalid credentials")]);
		expect(t.run).toThrow("Invalid credentials");
		expect(t.calls).toHaveLength(1);
		expect(t.pauses).toEqual([]);
	});
});
