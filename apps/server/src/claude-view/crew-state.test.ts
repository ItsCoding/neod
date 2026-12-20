import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { CREW_SCRIPT, type CrewScan, parseCrew } from "./crew.js";
import { CREW_CAPS, CrewTracker, EMPTY_CREW } from "./crew-state.js";
import {
	CRITIC_SESSION,
	SCOUT_SESSION,
	TEAM_NAME,
	TEAM_PROJECT,
	TEAM_SESSION,
	teamHome,
} from "./fixtures/team.js";
import type { LiveSession } from "./locate.js";

const OTHER = "99999999-9999-4999-8999-999999999999";
let home: string;
/** The fixture's scan; the teammate files' mtimes are zeroed (the tests' hook events use small `at` seconds). */
const run = (): CrewScan => {
	const scan = parseCrew(
		spawnSync(
			"/bin/sh",
			["-c", CREW_SCRIPT, "neo-script", TEAM_PROJECT, TEAM_SESSION, "1"],
			{ env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" },
		).stdout,
	);
	scan.mates = scan.mates.map((m) => ({ ...m, mtime: 0 }));
	return scan;
};
const live = (
	status: LiveSession["status"],
	waitingFor?: string,
	pid = 101,
): LiveSession => ({
	pid,
	sessionId: TEAM_SESSION,
	cwd: "/work/team",
	startedAt: 1,
	status,
	...(waitingFor ? { waitingFor } : {}),
});
const task = (id: string, status: string, over: object = {}) => ({
	id,
	subject: `task ${id}`,
	status: status as "pending",
	blockedBy: [],
	...over,
});
const scanWith = (over: Partial<CrewScan>): CrewScan => ({
	agents: [],
	mates: [],
	team: null,
	tasks: [],
	complete: true,
	...over,
});

beforeAll(async () => {
	home = await teamHome();
});

describe("the crew tracker", () => {
	let t = 1_000;
	const make = () => {
		t = 1_000;
		return new CrewTracker(TEAM_SESSION, () => t);
	};

	it("builds the team with member states from the config, the teammate files, the panes and the hooks", () => {
		const tracker = make();
		tracker.scan(run());
		tracker.probe(live("idle"), []);
		const members = tracker.state().team?.members;
		expect(members).toEqual([
			expect.objectContaining({
				name: "scout",
				color: "blue",
				lane: SCOUT_SESSION,
				state: "idle",
				pane: "%1",
			}),
			expect.objectContaining({
				name: "critic",
				color: "green",
				lane: CRITIC_SESSION,
				state: "busy",
			}),
		]);
		expect(members?.some((m) => m.name === "team-lead")).toBe(false);
		// a registry entry of a pane beats the config (later Claude versions)
		tracker.probe(live("idle"), [
			{
				pane: "%1",
				session: {
					...live("waiting", "permission prompt"),
					sessionId: OTHER,
					pid: 201,
				},
			},
		]);
		expect(tracker.state().team?.members[0]).toMatchObject({
			state: "waiting",
			waitingFor: "permission prompt",
		});
		// a TeammateIdle newer than the last activity makes a busy member idle
		t += 10;
		tracker.hook({
			event: "TeammateIdle",
			at: 1,
			session: TEAM_SESSION,
			teammate: "critic",
		});
		expect(tracker.state().team?.members[1]).toMatchObject({ state: "idle" });
		t += 10;
		tracker.hook({
			event: "PreToolUse",
			at: 2,
			session: OTHER,
			teammate: "critic",
		});
		expect(tracker.state().team?.members[1]).toMatchObject({ state: "busy" });
	});

	it("a member whose agent meta says finished is finished, and a member only the teammate file knows is added", () => {
		const tracker = make();
		const scan = run();
		scan.team = scan.team && {
			...scan.team,
			members: scan.team.members.filter((m) => m.name !== "critic"),
		};
		scan.agents.push({
			agentId: "afinished",
			ino: "1",
			size: 1,
			meta: { name: "scout", teamName: TEAM_NAME, finished: true },
		});
		scan.mates = scan.mates.filter((m) => m.name !== "scout");
		tracker.scan(scan);
		const members = tracker.state().team?.members ?? [];
		expect(members.map((m) => m.name)).toEqual(["scout", "critic"]);
		expect(members[0]).toMatchObject({ state: "finished", lane: "afinished" });
		expect(members[1]).toMatchObject({ name: "critic", lane: CRITIC_SESSION });
	});

	it("ignores a team whose lead is another session", () => {
		const tracker = make();
		const scan = run();
		scan.team = scan.team && { ...scan.team, leadSessionId: OTHER };
		tracker.scan(scan);
		const state = tracker.state();
		expect(state.team).toBeNull();
		// the task list of the implicit team of this session still shows
		expect(state.tasks.map((x) => x.id)).toEqual(["1", "2", "3"]);
	});

	it("orders the needs: the lead waiting, then teammates waiting, idle, then tasks done", () => {
		const tracker = make();
		tracker.scan(run());
		tracker.probe(live("waiting", "permission prompt"), [
			{
				pane: "%1",
				session: {
					...live("waiting", "input needed"),
					sessionId: OTHER,
					pid: 201,
				},
			},
		]);
		t += 1;
		tracker.hook({
			event: "TeammateIdle",
			at: 1,
			session: TEAM_SESSION,
			teammate: "critic",
		});
		const second = run();
		second.tasks[0]?.items.splice(1, 1, {
			...task("2", "completed", { owner: "critic" }),
		});
		tracker.scan(second);
		expect(tracker.state().needs.map((n) => n.id)).toEqual([
			"waiting",
			"mate-waiting:scout",
			"mate-idle:critic",
			"task:2",
		]);
		expect(tracker.state().needs[1]).toMatchObject({
			who: "scout",
			color: "blue",
			detail: "input needed",
			agentId: SCOUT_SESSION,
		});
	});

	it("shows an idle teammate only while the lead is not busy", () => {
		const tracker = make();
		tracker.scan(run());
		tracker.hook({
			event: "TeammateIdle",
			at: 1,
			session: TEAM_SESSION,
			teammate: "critic",
		});
		tracker.probe(live("busy"), []);
		expect(tracker.state().needs.map((n) => n.id)).not.toContain(
			"mate-idle:critic",
		);
		tracker.probe(live("idle"), []);
		expect(tracker.state().needs.map((n) => n.id)).toContain(
			"mate-idle:critic",
		);
	});

	it("an idle need ends after ten minutes and does not come back while the member stays idle", () => {
		const tracker = make();
		tracker.scan(run());
		tracker.probe(live("idle"), []);
		const ids = () => tracker.state().needs.map((n) => n.id);
		expect(ids()).toContain("mate-idle:scout");
		t += CREW_CAPS.idleNeedsMs + 1;
		expect(ids()).not.toContain("mate-idle:scout");
		t += 1_000;
		expect(ids()).not.toContain("mate-idle:scout");
	});

	it("reports a task done once, not on the first scan", () => {
		const tracker = make();
		const first = run();
		tracker.scan(first);
		expect(tracker.state().needs.some((n) => n.kind === "task-completed")).toBe(
			false,
		);
		t += 5_000;
		const second = run();
		second.tasks[0]?.items.splice(
			1,
			1,
			task("2", "completed", { owner: "scout", subject: "say done" }),
		);
		tracker.scan(second);
		const need = tracker.state().needs.find((n) => n.id === "task:2");
		expect(need).toMatchObject({
			kind: "task-completed",
			detail: "say done",
			who: "scout",
			color: "blue",
			since: 6_000,
		});
		t += 5_000;
		tracker.scan(second);
		expect(tracker.state().needs.find((n) => n.id === "task:2")?.since).toBe(
			6_000,
		);
		t += CREW_CAPS.recentMs;
		expect(tracker.state().needs.some((n) => n.id === "task:2")).toBe(false);
	});

	it("a task that is gone together with the whole list was completed", () => {
		const tracker = make();
		tracker.scan(run());
		t += 1_000;
		tracker.scan(scanWith({}));
		const ids = tracker.state().needs.map((n) => n.id);
		expect(ids).toEqual(["task:2", "task:3"]);
	});

	it("a TaskCompleted hook event reports the task before the next scan", () => {
		const tracker = make();
		tracker.scan(run());
		tracker.hook({
			event: "TaskCompleted",
			at: 1,
			session: TEAM_SESSION,
			task: "3",
		});
		const done = () =>
			tracker.state().needs.filter((n) => n.kind === "task-completed");
		expect(done()).toEqual([
			expect.objectContaining({ id: "task:3", detail: "check the echo" }),
		]);
		tracker.hook({
			event: "TaskCompleted",
			at: 1,
			session: TEAM_SESSION,
			task: "nope",
		});
		expect(done()).toHaveLength(1);
	});

	it("an incomplete scan keeps the previous state", () => {
		const tracker = make();
		tracker.scan(run());
		tracker.probe(live("idle"), []);
		const before = tracker.state();
		tracker.scan({ ...scanWith({}), complete: false });
		expect(tracker.state()).toEqual(before);
		expect(new CrewTracker(TEAM_SESSION, () => 0).state()).toEqual(EMPTY_CREW);
	});

	it("keeps since stable and caps the lists", () => {
		const tracker = make();
		const members = Array.from({ length: 40 }, (_, i) => ({
			name: `m${i}`,
			active: false,
		}));
		const items = Array.from({ length: 120 }, (_, i) =>
			task(String(i + 1), "pending"),
		);
		tracker.scan(
			scanWith({
				team: { name: TEAM_NAME, leadSessionId: TEAM_SESSION, members },
				tasks: [{ list: TEAM_NAME, items }],
			}),
		);
		tracker.probe(live("waiting", "x"), []);
		const state = tracker.state();
		expect(state.team?.members).toHaveLength(32);
		expect(state.tasks).toHaveLength(100);
		expect(state.needs).toHaveLength(8);
		const first = tracker.state().needs.map((n) => n.since);
		t += 500;
		expect(tracker.state().needs.map((n) => n.since)).toEqual(first);
	});

	it("sorts tasks by number, not by text", () => {
		const tracker = make();
		tracker.scan(
			scanWith({
				tasks: [
					{
						list: TEAM_NAME,
						items: [
							task("10", "pending"),
							task("9", "pending"),
							task("2", "pending"),
						],
					},
				],
				team: { name: TEAM_NAME, leadSessionId: TEAM_SESSION, members: [] },
			}),
		);
		expect(tracker.state().tasks.map((x) => x.id)).toEqual(["2", "9", "10"]);
	});

	it("a change of the task list is no task done (an older team's list, a team that appears)", () => {
		const tracker = make();
		const open = [task("1", "pending"), task("2", "in_progress")];
		// scan 1: the session's own implicit list, no team config yet
		tracker.scan(scanWith({ tasks: [{ list: TEAM_NAME, items: open }] }));
		expect(tracker.state().tasks.map((x) => x.id)).toEqual(["1", "2"]);
		t += 3_000;
		// scan 2: the lead made a team of its own, with a list that holds nothing yet
		tracker.scan(
			scanWith({
				team: { name: "mine", leadSessionId: TEAM_SESSION, members: [] },
				tasks: [
					{ list: "mine", items: [] },
					{ list: TEAM_NAME, items: open },
				],
			}),
		);
		expect(
			tracker.state().needs.filter((n) => n.kind === "task-completed"),
		).toEqual([]);
		t += 3_000;
		// scan 3: the lists as before: nothing was done
		tracker.scan(scanWith({ tasks: [{ list: TEAM_NAME, items: open }] }));
		expect(
			tracker.state().needs.filter((n) => n.kind === "task-completed"),
		).toEqual([]);
		expect(tracker.state().tasks.map((x) => x.status)).toEqual([
			"pending",
			"in_progress",
		]);
	});

	it("an older team of the same folder that names another lead never shows", () => {
		const tracker = make();
		const open = [task("1", "pending")];
		tracker.scan(scanWith({ tasks: [{ list: TEAM_NAME, items: open }] }));
		tracker.scan(
			scanWith({
				team: { name: "older", leadSessionId: OTHER, members: [] },
				tasks: [
					{ list: "older", items: [task("1", "completed")] },
					{ list: TEAM_NAME, items: open },
				],
			}),
		);
		const state = tracker.state();
		expect(state.team).toBeNull();
		expect(state.tasks.map((x) => x.status)).toEqual(["pending"]);
		expect(state.needs).toEqual([]);
	});

	it("a teammate whose transcript was written after its idle event is working again, by the machine's clock", () => {
		const tracker = make();
		const scan = run();
		tracker.scan(scan);
		tracker.hook({
			event: "TeammateIdle",
			at: 100,
			session: OTHER,
			teammate: "critic",
		});
		expect(tracker.state().team?.members[1]).toMatchObject({ state: "idle" });
		// the next scan finds the transcript written at second 150: busy, with no hook event naming the teammate
		const later = run();
		later.mates = later.mates.map((m) =>
			m.name === "critic" ? { ...m, mtime: 150 } : m,
		);
		tracker.scan(later);
		expect(tracker.state().team?.members[1]).toMatchObject({ state: "busy" });
		// idle again at 160 (an event of seconds on the machine's clock, whatever neo's clock says)
		tracker.hook({
			event: "TeammateIdle",
			at: 160,
			session: OTHER,
			teammate: "critic",
		});
		expect(tracker.state().team?.members[1]).toMatchObject({ state: "idle" });
		// a replay of the older idle event changes nothing
		tracker.hook({
			event: "TeammateIdle",
			at: 100,
			session: OTHER,
			teammate: "critic",
		});
		expect(tracker.state().team?.members[1]).toMatchObject({ state: "idle" });
	});

	it("keeps since for a need the cap cut, and bounds the names it remembers", () => {
		const tracker = make();
		const members = Array.from({ length: 12 }, (_, i) => ({
			name: `m${i}`,
			active: false,
		}));
		tracker.scan(
			scanWith({
				team: { name: TEAM_NAME, leadSessionId: TEAM_SESSION, members },
				tasks: [{ list: TEAM_NAME, items: [] }],
			}),
		);
		tracker.probe(live("idle"), []);
		const shown = () => tracker.state().needs.map((n) => `${n.id}@${n.since}`);
		const before = shown();
		expect(before).toHaveLength(8);
		// the lead starts waiting: a need that sorts first pushes the last idle one out of the cap
		t += 1_000;
		tracker.probe(live("waiting", "x"), []);
		const during = shown();
		expect(during[0]).toBe("waiting@2000");
		t += 1_000;
		tracker.probe(live("idle"), []);
		// the idle needs that were cut and come back keep their first time
		expect(shown()).toEqual(before);
		for (let i = 0; i < 200; i++)
			tracker.hook({
				event: "TeammateIdle",
				at: i,
				session: TEAM_SESSION,
				teammate: `x${i}`,
			});
		expect(() => tracker.state()).not.toThrow();
	});
});
