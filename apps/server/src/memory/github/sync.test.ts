import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryKey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { fakeGithub } from "../../../../../tests/support/fake-github.js";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { SecretStore } from "../../secrets/store.js";
import { type Activity, createActivity } from "../activity/store.js";
import { createActivityViews } from "../activity/views.js";
import { createActivityKeys } from "../keys.js";
import { createGithub, type Github } from "./sync.js";

// Pull requests asked from GitHub. No test reaches GitHub: every answer comes from the fake. Made-up values only.
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OWN = "github_pat_OWNkey0000000000000000000000";
const STACK = "github_pat_STACKkey000000000000000000";
const TITLE = "MARKERtitle raise the garden beds";
const LOG: string[] = [];

let dir: string;
let db: Db;
let clock: number;
/** Pull requests are collected (Timeline's own switch). */
let collected: boolean;
let secrets: SecretStore;
let activity: Activity;
let github: Github;
let fake: ReturnType<typeof fakeGithub>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-github-"));
	db = openDb(join(dir, "neo.db"));
	runMigrations(db);
	clock = NOW;
	LOG.length = 0;
	secrets = new SecretStore(db, randomBytes(32), () => clock);
	activity = createActivity({
		db,
		keys: createActivityKeys(secrets),
		clock: () => clock,
	});
	fake = fakeGithub();
	fake.user(OWN, "example-user");
	fake.user(STACK, "example-bot");
	fake.repo(
		"example-user/garden",
		[OWN],
		[
			{ number: 1, title: TITLE, login: "example-user", openedAt: NOW - DAY },
			{ number: 2, title: "of another", login: "someone", openedAt: NOW - DAY },
		],
	);
	github = createGithub({
		db,
		secrets,
		activity,
		fetch: fake.fetch,
		collected: () => collected,
		clock: () => clock,
		log: (message, detail) => LOG.push(`${message} ${JSON.stringify(detail)}`),
	});
	collected = true;
	db.$client
		.prepare(
			"insert into memory_device (id, name, platform, token_id, created_at) values ('d1', 'laptop', 'linux', 't1', 1)",
		)
		.run();
	project("p1", "example-user/garden", "yes");
});
afterEach(() => {
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

function project(
	id: string,
	name: string,
	answer: string,
	blocked = false,
	remote = `https://github.com/${name}.git`,
) {
	db.$client
		.prepare(
			"insert into memory_project (id, name, repository_key, blocked, created_at) values (?, ?, ?, ?, 1)",
		)
		.run(id, id, repositoryKey(remote), blocked ? 1 : 0);
	db.$client
		.prepare(
			"insert into memory_answer (project_id, device_id, local_id, answer) values (?, 'd1', ?, ?)",
		)
		.run(id, `local-${id}`, answer);
}

/** A git stack that signs in with a token, as the stacks keep it. */
function stack(id: string, name: string, repository: string) {
	db.$client
		.prepare(
			"insert into stack (id, name, source_kind, source, tags, auto_deploy, restart_policy, hooks, limits, created_at, updated_at) values (?, ?, 'git', ?, '[]', 'null', 'no', 'null', 'null', 1, 1)",
		)
		.run(
			id,
			name,
			JSON.stringify({
				type: "git",
				url: `https://github.com/${repository}`,
				branch: "main",
				auth: "token",
				allowLan: false,
			}),
		);
	secrets.put(`stack/${id}/git-token`, STACK);
}

const on = async () => {
	github.setOn(true);
	github.setKey("example-user", OWN);
	await github.tick();
};
const kept = () =>
	db.$client
		.prepare("select number, state from memory_pr order by number")
		.all();
const repos = () => github.status().repos;
const later = async (ms = 31 * 60_000) => {
	clock += ms;
	await github.tick();
};

describe("what is asked", () => {
	test("off asks nothing", async () => {
		github.setKey("example-user", OWN);
		await github.tick();
		await github.checkNow();
		expect(fake.asked).toEqual([]);
		expect(github.status().on).toBe(false);
	});

	test("with pull requests switched off under Timeline nothing is asked", async () => {
		collected = false;
		await on();
		await github.checkNow();
		expect(fake.asked).toEqual([]);
		collected = true;
		await later();
		expect(fake.asked.length).toBeGreaterThan(0);
	});

	test("no key asks nothing, not even for a public repository", async () => {
		github.setOn(true);
		await github.tick();
		expect(fake.asked).toEqual([]);
		expect(repos()).toMatchObject([
			{ repository: "example-user/garden", via: null, problem: "no-key" },
		]);
	});

	test("only repositories of projects answered Yes, not blocked, on GitHub", async () => {
		project("p2", "example-user/facts-only", "facts");
		project("p3", "example-user/not-wanted", "no");
		project("p4", "example-user/blocked", "yes", true);
		project("p5", "elsewhere", "yes", false, "https://git.example.com/u/x.git");
		await on();
		expect(repos().map((r) => r.repository)).toEqual(["example-user/garden"]);
		expect(fake.asked.map((a) => new URL(a.url).pathname)).toEqual([
			"/user",
			"/repos/example-user/garden/pulls",
		]);
		expect(fake.asked[0]?.headers["user-agent"]).toBe("neod-memory");
	});

	test("kept: what the key's account opened, and what a computer saw", async () => {
		await on();
		expect(kept()).toEqual([{ number: 1, state: "open" }]);
		activity.add({ device: "d1", project: "p1", session: "s", full: true }, [
			{ type: "pr", at: clock, number: 2, action: "commented" },
		]);
		await later();
		expect(kept()).toEqual([
			{ number: 1, state: "open" },
			{ number: 2, state: "open" },
		]);
	});

	test("the title is sealed and in no log, and the key is in no answer", async () => {
		await on();
		for (const file of readdirSync(dir))
			expect(readFileSync(join(dir, file)).includes("MARKERtitle"), file).toBe(
				false,
			);
		const views = createActivityViews({ db, activity, clock: () => clock });
		const found = views.timeline({ from: NOW - 7 * DAY, to: NOW + DAY });
		expect(found.entries).toMatchObject([
			{ kind: "pr", number: 1, title: TITLE, state: "open", device: null },
		]);
		expect(LOG.join("\n")).not.toContain("MARKERtitle");
		expect(JSON.stringify(github.status())).not.toContain(OWN);
		expect(github.status().keys).toEqual([
			{ owner: "example-user", endsIn: "0000", addedAt: NOW },
		]);
	});

	test("merged from GitHub stands on the day it was merged", async () => {
		fake.repo(
			"example-user/garden",
			[OWN],
			[
				{
					number: 3,
					title: "beds",
					login: "example-user",
					openedAt: NOW - 3 * DAY,
					mergedAt: NOW - DAY,
				},
			],
		);
		await on();
		const views = createActivityViews({ db, activity, clock: () => clock });
		expect(
			views.timeline({ from: NOW - 7 * DAY, to: NOW + DAY }).entries,
		).toMatchObject([
			{ at: NOW - DAY, state: "merged" },
			{ at: NOW - 3 * DAY, state: "open" },
		]);
	});

	test("304 changes nothing", async () => {
		await on();
		await later();
		expect(fake.asked.at(-1)?.headers["if-none-match"]).toBeDefined();
		expect(kept()).toEqual([{ number: 1, state: "open" }]);
		expect(repos()[0]).toMatchObject({ checkedAt: clock });
	});

	test("a quiet repository is asked once a day, a busy one every half hour", async () => {
		await on();
		const before = fake.asked.length;
		// the open pull request makes it busy
		await later(10 * 60_000);
		expect(fake.asked).toHaveLength(before);
		await later();
		expect(fake.asked.length).toBeGreaterThan(before);
	});

	test("check now at most once a minute", async () => {
		await on();
		const before = fake.asked.length;
		await github.checkNow();
		await github.checkNow();
		expect(fake.asked).toHaveLength(before + 1);
	});
});

describe("whose key", () => {
	test("a stack token goes only to its own repository", async () => {
		stack("st1", "garden-stack", "example-user/garden");
		fake.repo("example-user/garden", [STACK], []);
		fake.repo("example-user/other", [OWN], []);
		project("p2", "example-user/other", "yes");
		await on();
		for (const request of fake.asked) {
			const token = request.headers.authorization?.replace("Bearer ", "");
			if (request.url.includes("/other/")) expect(token).toBe(OWN);
			if (token === STACK)
				expect(request.url).toMatch(/\/user$|\/example-user\/garden\//);
		}
		expect(repos()).toMatchObject([
			{ via: "stack", stack: "garden-stack" },
			{ via: "key" },
		]);
	});

	test("a stack token GitHub refuses gives way to the own key", async () => {
		stack("st1", "garden-stack", "example-user/garden");
		await on();
		expect(kept()).toEqual([{ number: 1, state: "open" }]);
		expect(repos()).toMatchObject([{ via: "key" }]);
	});

	test("401 stops using the key and says since when, until it is replaced", async () => {
		fake.forget(OWN);
		await on();
		expect(github.status().keys).toEqual([
			{
				owner: "example-user",
				endsIn: "0000",
				addedAt: NOW,
				refusedSince: NOW,
			},
		]);
		expect(repos()).toMatchObject([{ via: null, problem: "refused" }]);
		const before = fake.asked.length;
		await later(DAY);
		expect(fake.asked).toHaveLength(before);
		fake.user(OWN, "example-user");
		github.setKey("example-user", OWN);
		await later(DAY);
		expect(kept()).toHaveLength(1);
		expect(github.status().keys[0]?.refusedSince).toBeUndefined();
	});

	test("404 says no access and keeps what computers saw", async () => {
		fake.repo("example-user/garden", [], []);
		activity.add({ device: "d1", project: "p1", session: "s", full: true }, [
			{ type: "pr", at: clock, number: 2, action: "created" },
		]);
		await on();
		expect(repos()).toMatchObject([{ problem: "no-access" }]);
		expect(kept()).toEqual([{ number: 2, state: null }]);
	});

	test("403 with nothing remaining waits until the reset", async () => {
		fake.answer(
			() =>
				new Response("{}", {
					status: 403,
					headers: {
						"x-ratelimit-remaining": "0",
						"x-ratelimit-reset": String((NOW + 2 * HOUR) / 1000),
					},
				}),
		);
		await on();
		expect(repos()).toMatchObject([{ problem: "limited" }]);
		fake.answer(undefined);
		const before = fake.asked.length;
		await later(HOUR);
		expect(fake.asked).toHaveLength(before);
		await later(HOUR + 60_000);
		expect(kept()).toHaveLength(1);
	});

	test("no request leaves api.github.com; a redirect elsewhere is not followed", async () => {
		fake.answer((url) =>
			url.pathname === "/user"
				? new Response(null, {
						status: 302,
						headers: { location: "https://evil.example.com/user" },
					})
				: undefined,
		);
		await on();
		for (const request of fake.asked)
			expect(new URL(request.url).host).toBe("api.github.com");
		expect(repos()).toMatchObject([{ problem: "unreachable" }]);
	});

	test("removing the key removes it from the secret store", async () => {
		await on();
		github.removeKey("example-user");
		expect(secrets.has("memory/github/example-user")).toBe(false);
		expect(github.status().keys).toEqual([]);
	});

	test("a key that is none is refused without repeating it", () => {
		expect(() => github.setKey("example-user", "hunter2")).toThrow(
			"That does not look like a GitHub token.",
		);
		expect(() => github.setKey("../evil", OWN)).toThrow();
	});
});

describe("deleting", () => {
	test("deleting the project's data removes titles, and they do not come back", async () => {
		await on();
		activity.remove({ by: "project", project: "p1" }, clock);
		expect(kept()).toEqual([]);
		await later();
		await github.checkNow();
		expect(kept()).toEqual([]);
	});

	test("a forgotten project takes its repository with it", async () => {
		await on();
		db.$client.prepare("delete from memory_project where id = 'p1'").run();
		expect(kept()).toEqual([]);
		expect(repos()).toEqual([]);
	});
});
