import type { DockerDriver, VmDriver } from "@neo/host";
import { and, eq, gte, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	dockerBackupRun,
	setting,
	stack,
	stackRevision,
	vmBackup,
} from "../db/schema.js";
import type { ActivityEventSink } from "./events.js";

// The places in neo that already know when something happened. Each feeds the timeline through the `ActivityEventSink`; the
// ones that read tables are safe to run every round because every event carries a `dedupeKey`.

const DAY_MS = 86_400_000;
/** How far back a poll looks: long enough to catch what finished while neo was down, short of the whole history. */
const LOOK_BACK_MS = 2 * DAY_MS;
const POLL_LIMIT = 300;
const HOUR_MS = 3_600_000;

/** Deploys (a revision that is not running any more), VM backups and Docker backups of the last two days. */
export function pollRecords(
	db: Db,
	events: ActivityEventSink,
	now: number,
): void {
	const since = now - LOOK_BACK_MS;

	const revisions = db
		.select({
			stackId: stackRevision.stackId,
			name: stack.name,
			rev: stackRevision.rev,
			at: stackRevision.at,
			trigger: stackRevision.trigger,
			result: stackRevision.result,
		})
		.from(stackRevision)
		.innerJoin(stack, eq(stack.id, stackRevision.stackId))
		.where(
			and(gte(stackRevision.at, since), ne(stackRevision.result, "running")),
		)
		.limit(POLL_LIMIT)
		.all();
	for (const r of revisions) {
		const what: Record<string, [string, "info" | "warn" | "error"]> = {
			succeeded: [`Deployed ${r.name} (revision ${r.rev})`, "info"],
			failed: [`Deploy of ${r.name} failed (revision ${r.rev})`, "error"],
			cancelled: [`Deploy of ${r.name} was cancelled`, "warn"],
			interrupted: [`Deploy of ${r.name} was interrupted`, "warn"],
			"needs-approval": [`${r.name} waits for approval to deploy`, "warn"],
		};
		const [title, severity] = what[r.result] ?? [
			`${r.name} deploy ${r.result}`,
			"info",
		];
		events.push({
			at: r.at,
			kind: "deploy",
			severity,
			title,
			detail: `Started by: ${r.trigger}`,
			subjectKind: "stack",
			subjectKey: r.name,
			source: "stacks",
			dedupeKey: `deploy:${r.stackId}:${r.rev}:${r.result}`,
		});
	}

	const vmBackups = db
		.select()
		.from(vmBackup)
		.where(and(gte(vmBackup.startedAt, since), ne(vmBackup.state, "running")))
		.limit(POLL_LIMIT)
		.all();
	for (const b of vmBackups) {
		const ok = b.state === "succeeded";
		events.push({
			at: b.finishedAt ?? b.startedAt,
			kind: "backup",
			severity: ok ? "info" : "error",
			title: ok
				? `Backup of ${b.machineName} finished`
				: `Backup of ${b.machineName} failed`,
			detail: ok ? `${b.kind} backup` : (b.message ?? `${b.kind} backup`),
			subjectKind: "vm",
			subjectKey: b.machineUuid,
			source: "backups",
			dedupeKey: `vmbackup:${b.id}:${b.state}`,
		});
	}

	const runs = db
		.select({
			id: dockerBackupRun.id,
			at: dockerBackupRun.at,
			kind: dockerBackupRun.kind,
			result: dockerBackupRun.result,
			error: dockerBackupRun.error,
			stackName: stack.name,
		})
		.from(dockerBackupRun)
		.leftJoin(stack, eq(stack.id, dockerBackupRun.stackId))
		.where(
			and(
				gte(dockerBackupRun.at, since),
				ne(dockerBackupRun.result, "running"),
			),
		)
		.limit(POLL_LIMIT)
		.all();
	for (const r of runs) {
		const subject = r.stackName ?? "Docker";
		const verb: Record<string, string> = {
			backup: "Backup",
			restore: "Restore",
			maintain: "Backup maintenance",
		};
		const ok = r.result === "succeeded";
		events.push({
			at: r.at,
			kind: "backup",
			severity: ok ? "info" : r.result === "failed" ? "error" : "warn",
			title: `${verb[r.kind] ?? "Backup"} of ${subject} ${
				ok ? "finished" : r.result === "failed" ? "failed" : "was interrupted"
			}`,
			detail: ok ? null : r.error,
			subjectKind: r.stackName ? "stack" : null,
			subjectKey: r.stackName,
			source: "backups",
			dedupeKey: `dbackup:${r.id}:${r.result}`,
		});
	}
}

/**
 * Container deaths, restarts and out-of-memory kills. A container that flaps is one row per action and hour (dedupeKey
 * `docker:<name>:<action>:<hour>`), whose detail counts the repeats, so one crash loop cannot push the other events out of the
 * timeline.
 */
export function watchDocker(
	docker: Pick<DockerDriver, "watch">,
	events: ActivityEventSink,
	clock: () => number = Date.now,
): () => void {
	const seen = new Map<string, { hour: number; count: number }>();
	return docker.watch((e) => {
		if (e.type !== "container" || !e.name) return;
		const text =
			e.action === "oom"
				? ["ran out of memory", "error"]
				: e.action === "die"
					? ["stopped", "info"]
					: e.action === "restart"
						? ["restarted", "info"]
						: null;
		if (!text) return;
		const now = clock();
		const hour = Math.floor((e.at || now) / HOUR_MS);
		const key = `${e.name}\u0000${e.action}`;
		const dedupeKey = `docker:${e.name}:${e.action}:${hour}`.slice(0, 200);
		const stack = e.project ? `Stack ${e.project}` : null;
		const before = seen.get(key);
		if (before && before.hour === hour) {
			before.count += 1;
			events.amend?.(
				dedupeKey,
				`${stack ? `${stack}. ` : ""}${before.count} times this hour`,
			);
			return;
		}
		seen.set(key, { hour, count: 1 });
		if (seen.size > 500)
			for (const [k, v] of seen) if (v.hour < hour) seen.delete(k);
		events.push({
			at: e.at || now,
			kind: "container",
			severity: text[1] === "error" ? "error" : "info",
			title: `Container ${e.name} ${text[0]}`,
			detail: stack,
			// A stack's page shows its containers' events; a container outside any stack has its own subject.
			subjectKind: e.project ? "stack" : "container",
			subjectKey: e.project ?? e.name,
			source: "docker",
			dedupeKey,
		});
	});
}

const VM_TEXT: Record<string, [string, "info" | "warn" | "error"]> = {
	started: ["started", "info"],
	stopped: ["stopped", "info"],
	shutdown: ["is shutting down", "info"],
	crashed: ["crashed", "error"],
	suspended: ["was paused", "info"],
	resumed: ["resumed", "info"],
	pmsuspended: ["was suspended", "info"],
};

/** Machine state changes from libvirt's events; the machine's uuid is looked up so its page can show its own strip. */
export function watchVm(
	vm: Pick<VmDriver, "watch" | "list">,
	events: ActivityEventSink,
	clock: () => number = Date.now,
): () => void {
	return vm.watch((e) => {
		if (e.type !== "domain") return;
		const text = VM_TEXT[e.event];
		if (!text) return;
		void vm.list().then(
			(machines) => {
				const m = machines.find((x) => x.name === e.name);
				events.push({
					at: e.at || clock(),
					kind: "vm",
					severity: text[1],
					title: `Machine ${e.name} ${text[0]}`,
					detail: e.detail || null,
					subjectKind: m ? "vm" : null,
					subjectKey: m?.id ?? null,
					source: "libvirt",
					dedupeKey: null,
				});
			},
			() => {
				events.push({
					at: e.at || clock(),
					kind: "vm",
					severity: text[1],
					title: `Machine ${e.name} ${text[0]}`,
					detail: null,
					subjectKind: null,
					subjectKey: null,
					source: "libvirt",
					dedupeKey: null,
				});
			},
		);
	});
}

const VERSION_KEY = "activity.lastVersion";

/** neo's own upgrades: the version the last start saw against this one. A first start only records the version. */
export function noteVersion(
	db: Db,
	events: ActivityEventSink,
	version: string,
	now: number,
): void {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, VERSION_KEY))
		.get();
	const before = typeof row?.value === "string" ? row.value : null;
	if (before === version) return;
	db.insert(setting)
		.values({ key: VERSION_KEY, value: version, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: version, updatedAt: now },
		})
		.run();
	if (before === null) return;
	events.push({
		at: now,
		kind: "upgrade",
		severity: "info",
		title: `neod was updated to ${version}`,
		detail: `Before: ${before}`,
		subjectKind: null,
		subjectKey: null,
		source: "neo",
		dedupeKey: `upgrade:${before}>${version}`,
	});
}
