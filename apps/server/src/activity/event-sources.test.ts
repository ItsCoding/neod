import type { DockerEvent, VmEvent } from "@neo/host";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	noteVersion,
	pollRecords,
	watchDocker,
	watchVm,
} from "./event-sources.js";
import { ActivityEvents } from "./events.js";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const events = new ActivityEvents({ db, clock: () => NOW });
	return { db, events };
}

const addStack = (db: ReturnType<typeof openDb>, id: string, name: string) =>
	db.$client
		.prepare(
			"insert into stack (id, name, source_kind, source, tags, auto_deploy, restart_policy, hooks, limits, created_at, updated_at) values (?, ?, 'inline', '{}', '[]', '{}', 'always', '{}', '{}', 1, 1)",
		)
		.run(id, name);

const addRevision = (
	db: ReturnType<typeof openDb>,
	stackId: string,
	rev: number,
	at: number,
	result: string,
	trigger = "manual",
) =>
	db.$client
		.prepare(
			"insert into stack_revision (stack_id, rev, at, trigger, compose_text, compose_sha256, env_plain, secret_keys, images, risks, result) values (?, ?, ?, ?, '', '', '{}', '[]', '[]', '[]', ?)",
		)
		.run(stackId, rev, at, trigger, result);

describe("pollRecords", () => {
	test("deploys that finished become events with their stack as subject, once however often it runs", () => {
		const { db, events } = setup();
		addStack(db, "s1", "web");
		addRevision(db, "s1", 1, NOW - HOUR, "succeeded", "webhook");
		addRevision(db, "s1", 2, NOW - 2 * HOUR, "failed");
		addRevision(db, "s1", 3, NOW - 3 * HOUR, "running");
		addRevision(db, "s1", 4, NOW - 5 * 24 * HOUR, "succeeded");
		pollRecords(db, events, NOW);
		pollRecords(db, events, NOW);
		const list = events.list();
		expect(list.map((e) => e.title)).toEqual([
			"Deployed web (revision 1)",
			"Deploy of web failed (revision 2)",
		]);
		expect(list[0]).toMatchObject({
			kind: "deploy",
			severity: "info",
			subjectKind: "stack",
			subjectKey: "web",
			detail: "Started by: webhook",
			source: "stacks",
		});
		expect(list[1]?.severity).toBe("error");
	});

	test("a deploy that was running and then finished is a new event; one event per result", () => {
		const { db, events } = setup();
		addStack(db, "s1", "web");
		addRevision(db, "s1", 1, NOW - HOUR, "running");
		pollRecords(db, events, NOW);
		expect(events.list()).toHaveLength(0);
		db.$client.prepare("update stack_revision set result = 'succeeded'").run();
		pollRecords(db, events, NOW);
		expect(events.list()).toHaveLength(1);
	});

	test("VM and Docker backups, finished only", () => {
		const { db, events } = setup();
		addStack(db, "s1", "web");
		const vm = db.$client.prepare(
			"insert into vm_backup (id, machine_uuid, machine_name, mount, path, kind, state, started_at, finished_at, message) values (?, ?, ?, 'nas', '/p', 'scheduled', ?, ?, ?, ?)",
		);
		vm.run(
			"b1",
			"uuid-1",
			"win11",
			"succeeded",
			NOW - HOUR,
			NOW - HOUR + 60_000,
			null,
		);
		vm.run(
			"b2",
			"uuid-1",
			"win11",
			"failed",
			NOW - 2 * HOUR,
			NOW - 2 * HOUR + 1000,
			"disk full",
		);
		vm.run("b3", "uuid-2", "haos", "running", NOW - 100, null, null);
		const run = db.$client.prepare(
			"insert into docker_backup_run (id, job_id, stack_id, kind, at, result, error) values (?, 'j', ?, ?, ?, ?, ?)",
		);
		run.run("r1", "s1", "backup", NOW - HOUR, "succeeded", null);
		run.run("r2", null, "maintain", NOW - 2 * HOUR, "failed", "repo locked");
		run.run("r3", "s1", "backup", NOW - 100, "running", null);
		pollRecords(db, events, NOW);
		const list = events.list();
		expect(list.map((e) => e.title).sort()).toEqual(
			[
				"Backup of win11 failed",
				"Backup of win11 finished",
				"Backup of web finished",
				"Backup maintenance of Docker failed",
			].sort(),
		);
		const failed = list.find((e) => e.title === "Backup of win11 failed");
		expect(failed).toMatchObject({
			severity: "error",
			detail: "disk full",
			subjectKind: "vm",
			subjectKey: "uuid-1",
		});
		expect(
			list.find((e) => e.title === "Backup of web finished"),
		).toMatchObject({
			subjectKind: "stack",
			subjectKey: "web",
		});
		expect(
			list.find((e) => e.title.startsWith("Backup maintenance"))?.subjectKind,
		).toBeNull();
	});

	test("a stack name that tries to be text is only text", () => {
		const { db, events } = setup();
		addStack(db, "s1", "x\nWeb");
		addRevision(db, "s1", 1, NOW - HOUR, "succeeded");
		pollRecords(db, events, NOW);
		expect(events.list()[0]).toMatchObject({
			title: "Deployed x Web (revision 1)",
			subjectKey: null,
		});
	});
});

describe("watchDocker", () => {
	function dockerStub() {
		let listener: ((e: DockerEvent) => void) | undefined;
		return {
			driver: {
				watch(cb: (e: DockerEvent) => void) {
					listener = cb;
					return () => {
						listener = undefined;
					};
				},
			},
			emit: (e: DockerEvent) => listener?.(e),
			get listening() {
				return listener !== undefined;
			},
		};
	}
	const ev = (
		action: string,
		name: string,
		project: string | null,
		at: number,
	): DockerEvent => ({
		type: "container",
		action,
		id: "x",
		name,
		project,
		at,
	});

	test("deaths, restarts and out-of-memory kills become events; starts and other types do not", () => {
		const { events } = setup();
		const docker = dockerStub();
		const off = watchDocker(docker.driver, events, () => NOW);
		docker.emit(ev("start", "web-1", "web", NOW));
		docker.emit({
			type: "network",
			action: "create",
			id: "n",
			name: "net",
			project: null,
			at: NOW,
		});
		docker.emit({ type: "resync" });
		docker.emit(ev("die", "web-1", "web", NOW));
		docker.emit(ev("restart", "db-1", "web", NOW + 1));
		docker.emit(ev("oom", "solo", null, NOW + 2));
		const list = events.list();
		expect(list.map((e) => e.title)).toEqual([
			"Container solo ran out of memory",
			"Container db-1 restarted",
			"Container web-1 stopped",
		]);
		expect(list[0]).toMatchObject({
			severity: "error",
			subjectKind: "container",
			subjectKey: "solo",
		});
		expect(list[1]).toMatchObject({ subjectKind: "stack", subjectKey: "web" });
		off();
		expect(docker.listening).toBe(false);
	});

	test("a container that flaps is one row an hour per action, counting the repeats; the next hour starts a new row", () => {
		const { events } = setup();
		const docker = dockerStub();
		let now = NOW - (NOW % HOUR);
		watchDocker(docker.driver, events, () => now);
		for (let i = 0; i < 5; i++) {
			docker.emit(ev("die", "flappy", "web", now));
			now += 10_000;
		}
		docker.emit(ev("restart", "flappy", "web", now));
		const list = events.list();
		expect(list).toHaveLength(2);
		expect(list.find((e) => e.title.endsWith("stopped"))?.detail).toBe(
			"Stack web. 5 times this hour",
		);
		expect(list.find((e) => e.title.endsWith("restarted"))?.detail).toBe(
			"Stack web",
		);
		now += HOUR;
		docker.emit(ev("die", "flappy", "web", now));
		expect(events.list()).toHaveLength(3);
	});

	test("a crash loop for two days leaves the other events in the timeline", () => {
		const { db, events } = setup();
		const docker = dockerStub();
		let now = NOW;
		watchDocker(docker.driver, events, () => now);
		addStack(db, "s1", "web");
		addRevision(db, "s1", 1, NOW - HOUR, "succeeded");
		pollRecords(db, events, NOW);
		for (let i = 0; i < (2 * 24 * 3600) / 5; i++) {
			docker.emit(ev("die", "loop", null, now));
			docker.emit(ev("restart", "loop", null, now));
			now += 5000;
		}
		const list = events.list({ limit: 200 });
		expect(list.some((e) => e.title === "Deployed web (revision 1)")).toBe(
			true,
		);
		expect(
			list.filter((e) => e.title.startsWith("Container loop")),
		).toHaveLength(2 * 48);
	});
});

describe("watchVm", () => {
	test("state changes become events with the machine's uuid as subject", async () => {
		const { events } = setup();
		let listener: ((e: VmEvent) => void) | undefined;
		const vm = {
			watch(cb: (e: VmEvent) => void) {
				listener = cb;
				return () => {};
			},
			async list() {
				return [{ id: "uuid-1", name: "web" }] as never;
			},
		};
		watchVm(vm, events, () => NOW);
		listener?.({
			type: "domain",
			name: "web",
			event: "started",
			detail: "Booted",
			at: NOW,
		});
		listener?.({
			type: "domain",
			name: "web",
			event: "crashed",
			detail: "",
			at: NOW + 1,
		});
		listener?.({
			type: "domain",
			name: "web",
			event: "defined",
			detail: "",
			at: NOW + 2,
		});
		listener?.({ type: "resync" });
		listener?.({ type: "notice", name: "web", code: "x", message: "m" });
		await new Promise((r) => setTimeout(r, 0));
		const list = events.list();
		expect(list.map((e) => e.title)).toEqual([
			"Machine web crashed",
			"Machine web started",
		]);
		expect(list[0]).toMatchObject({
			severity: "error",
			subjectKind: "vm",
			subjectKey: "uuid-1",
			kind: "vm",
		});
		expect(list[1]?.detail).toBe("Booted");
	});

	test("when the machines cannot be listed the event is still recorded, without a subject", async () => {
		const { events } = setup();
		let listener: ((e: VmEvent) => void) | undefined;
		watchVm(
			{
				watch(cb) {
					listener = cb;
					return () => {};
				},
				async list() {
					throw new Error("libvirt down");
				},
			},
			events,
			() => NOW,
		);
		listener?.({
			type: "domain",
			name: "web",
			event: "stopped",
			detail: "",
			at: NOW,
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(events.list()[0]).toMatchObject({
			title: "Machine web stopped",
			subjectKind: null,
		});
	});
});

describe("noteVersion", () => {
	test("the first start only records the version; a different one later is an upgrade event, once", () => {
		const { db, events } = setup();
		noteVersion(db, events, "0.9.0-abc", NOW);
		expect(events.list()).toEqual([]);
		noteVersion(db, events, "0.9.0-abc", NOW + 1);
		expect(events.list()).toEqual([]);
		noteVersion(db, events, "0.10.0-def", NOW + 2);
		noteVersion(db, events, "0.10.0-def", NOW + 3);
		expect(events.list()).toHaveLength(1);
		expect(events.list()[0]).toMatchObject({
			kind: "upgrade",
			title: "neod was updated to 0.10.0-def",
			detail: "Before: 0.9.0-abc",
		});
	});
});
