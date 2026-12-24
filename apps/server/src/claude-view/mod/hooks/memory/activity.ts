// What the mod notes about the work in a folder answered Yes or "Only facts": tokens of each model request, limit readings, the
// owner's commits and the pull requests Claude ran `gh` for. It is queued in the plugin's store and sent by send.ts, after neod
// was asked about the folder. "Only facts" keeps numbers only: no subject, no branch, no address. No file name is ever noted.

import type { MemoryActivityEvent, MemoryPrAction } from "./memory.js";
import { cleanRemote } from "./memory-rows.js";
import { removeSecrets } from "./memory-secrets.js";
import {
	type Api,
	homesOf,
	inside,
	loadProjects,
	normalPath,
	type Project,
	randomId,
} from "./state.js";

const QUEUE = "activity.queue";
const QUEUE_MAX = 2_000;
const DAY = 86_400_000;
const LOOK_BACK = 30 * DAY;
const SHAS_KEPT = 500;
const GIT_MS = 10_000;
const WINDOWS = ["five_hour", "seven_day", "spend_limit"];
const ACTIONS = [
	"created",
	"edited",
	"merged",
	"commented",
	"closed",
	"reopened",
	"ready",
	"draft",
];
const MODEL = /^[A-Za-z0-9._:@/[\]-]{1,120}$/;
const SHA = /^[0-9a-f]{40}$/;
/** So that a repository's own settings start no program and fetch nothing while its history is read. */
const SAFE_GIT = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"log.showSignature=false",
	"-c",
	"protocol.ext.allow=never",
];

export interface Queued {
	id: string;
	localId: string;
	/** Claude Code's session id. */
	session: string;
	event: MemoryActivityEvent;
}

const object = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const strings = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((v): v is string => typeof v === "string")
		: [];
const count = (value: unknown): number =>
	Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;

export async function queued($: Api): Promise<Queued[]> {
	const held = await $.store.get(QUEUE);
	return Array.isArray(held) ? (held as Queued[]) : [];
}

/** Reads, changes and writes the queue in one step, also against other sessions. */
export async function changeQueue(
	$: Api,
	change: (list: Queued[]) => Queued[],
): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const held = await $.store.get(QUEUE, { isVersioned: true });
		const list = Array.isArray(held.value) ? (held.value as Queued[]) : [];
		const { isSet } = await $.store.set(QUEUE, change(list), {
			ifVersion: held.version,
		});
		if (isSet) return;
	}
}

async function add(
	$: Api,
	project: Project,
	events: MemoryActivityEvent[],
): Promise<void> {
	if (events.length === 0) return;
	const session = await $.session.id();
	const more = events.map((event) => ({
		id: randomId(),
		localId: project.localId,
		session,
		event,
	}));
	await changeQueue($, (list) => {
		const all = [...list, ...more];
		// the oldest token counts go first: there are the most of them
		let over = all.length - QUEUE_MAX;
		if (over <= 0) return all;
		const kept = all.filter((item) => {
			if (over <= 0 || item.event.type !== "usage") return true;
			over--;
			return false;
		});
		return kept.slice(-QUEUE_MAX);
	});
}

/** The session's project, where its folder is answered Yes or "Only facts". */
async function answered(
	$: Api,
	open: string | undefined,
): Promise<Project | null> {
	if (!open) return null;
	const project = (await loadProjects($))[open];
	return project?.answer === "yes" || project?.answer === "facts"
		? project
		: null;
}

export async function stepped(
	$: Api,
	open: string | undefined,
	e: unknown,
	result: unknown,
): Promise<void> {
	const usage = object(object(result).usage);
	if (typeof usage.model !== "string") return;
	const project = await answered($, open);
	if (!project) return;
	const { turnId, index, agentId } = object(e);
	const cost = (await $.session.usage()).cost;
	await add($, project, [
		{
			type: "usage",
			key: `${String(turnId)}:${typeof agentId === "string" ? agentId : "main"}:${count(index)}`.slice(
				0,
				200,
			),
			at: await $.clock.now(),
			model: MODEL.test(usage.model) ? usage.model : "other",
			agent: typeof agentId === "string",
			input: count(usage.input_tokens),
			output: count(usage.output_tokens),
			cacheRead: count(usage.cache_read_input_tokens),
			cacheWrite: count(usage.cache_creation_input_tokens),
			...(cost &&
			!cost.hasUnknownPrice &&
			cost.usd >= 0 &&
			cost.usd <= 1_000_000
				? { costTotal: cost.usd }
				: {}),
		},
	]);
}

/** What a Bash call did with git and `gh`, where Claude Code says so. */
export async function ran(
	$: Api,
	open: string | undefined,
	result: unknown,
): Promise<void> {
	const did = object(object(object(result).result).gitOperation);
	const commit = object(did.commit);
	const pr = object(did.pr);
	if (typeof commit.sha !== "string" && typeof pr.number !== "number") return;
	const project = await answered($, open);
	if (!project) return;
	if (typeof commit.sha === "string" && /^[0-9a-f]{4,40}$/.test(commit.sha)) {
		const key = `activity.claude.${project.localId}`;
		await $.store.set(
			key,
			[...strings(await $.store.get(key)), commit.sha].slice(-SHAS_KEPT),
		);
	}
	const { number, action, changed, url } = pr;
	if (
		!Number.isSafeInteger(number) ||
		(number as number) <= 0 ||
		!ACTIONS.includes(action as string) ||
		changed === false ||
		!project.repository
	)
		return;
	const key = `activity.prs.${project.localId}`;
	const known = Array.isArray(await $.store.get(key))
		? ((await $.store.get(key)) as number[])
		: [];
	// only a pull request of the folder's own repository: named by its address, or one already seen with it
	const address =
		typeof url === "string" && url.startsWith("https://") && url.length <= 500
			? url
			: undefined;
	if (address) {
		const repository = cleanRemote(address.replace(/\/pull\/\d+.*$/, ""));
		if (repository?.toLowerCase() !== project.repository.toLowerCase()) return;
		if (!known.includes(number as number))
			await $.store.set(key, [...known, number].slice(-SHAS_KEPT));
	} else if (!known.includes(number as number)) return;
	await add($, project, [
		{
			type: "pr",
			at: await $.clock.now(),
			number: number as number,
			action: action as MemoryPrAction,
			...(address && project.answer === "yes" ? { url: address } : {}),
		},
	]);
}

// one digest per account and process: reading the limits happens often
let hashed: { id: string; hash: string } | undefined;

/** The first 16 hex digits of the SHA-256 of the account's id; "" where Claude Code names none. */
async function accountOf($: Api): Promise<string> {
	try {
		const id = (await $.session.identity()).accountId;
		if (!id) return "";
		if (hashed?.id === id) return hashed.hash;
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(id),
		);
		const hash = [...new Uint8Array(digest).slice(0, 8)]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		hashed = { id, hash };
		return hash;
	} catch {
		return "";
	}
}

/** The limits as Claude Code last heard them, one reading per window and whole percent. */
async function limits($: Api, project: Project): Promise<void> {
	const rateLimits = (await $.session.usage()).rateLimits;
	if (!Array.isArray(rateLimits) || rateLimits.length === 0) return;
	const account = await accountOf($);
	const seen = object(await $.store.get("activity.limits"));
	const at = await $.clock.now();
	const events: MemoryActivityEvent[] = [];
	for (const { kind, percentUsed, resetsAt } of rateLimits) {
		if (!WINDOWS.includes(kind) || !(percentUsed >= 0 && percentUsed <= 1000))
			continue;
		const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
		const mark = `${account}:${Math.floor(percentUsed)}:${Number.isFinite(reset) ? Math.round(reset / 60_000) : ""}`;
		if (seen[kind] === mark) continue;
		seen[kind] = mark;
		events.push({
			type: "limit",
			at,
			window: kind as "five_hour" | "seven_day" | "spend_limit",
			percent: percentUsed,
			...(Number.isFinite(reset) && reset >= 0 ? { resetsAt: reset } : {}),
			account,
		});
	}
	if (events.length === 0) return;
	await add($, project, events);
	await $.store.set("activity.limits", seen);
}

/** A subject or branch name as it may leave: one line, without known secrets, cut to fit. */
async function line($: Api, text: string): Promise<string> {
	const one = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
	const clean = await $.session.redact(removeSecrets(one).text);
	const cut = clean.slice(0, 200);
	return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** The owner's own commits since the Yes, at most of the last 30 days, with their changed lines. */
async function commits($: Api, project: Project): Promise<void> {
	let repo: { root: string } | null = null;
	try {
		repo = await $.session.repo();
	} catch {
		return;
	}
	if (!repo?.root) return;
	const root = repo.root;
	// the folder's own repository, not one around the home folder or one the session moved into
	const homes = await homesOf($);
	if (homes.some((home) => inside(home, root))) return;
	if (!project.roots.some((r) => normalPath(r) === normalPath(root))) return;
	const git = (args: string[]) =>
		$.process.run(["git", ...SAFE_GIT, ...args], {
			cwd: root,
			timeoutMs: GIT_MS,
			env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
		});
	const asked = await git(["config", "--get", "user.email"]);
	const email = asked.exitCode === 0 ? asked.stdout.trim() : "";
	if (email === "") return;

	const now = await $.clock.now();
	const fromKey = `activity.from.${project.localId}`;
	let from = (await $.store.get(fromKey)) as number | undefined;
	if (typeof from !== "number") {
		from = now;
		await $.store.set(fromKey, from);
	}
	const since = project.older === true ? 0 : project.since;
	const floor = Math.max(
		now - LOOK_BACK,
		project.answer === "yes" ? since : from,
	);
	const cursorKey = `activity.git.${project.localId}`;
	const cursor = object(await $.store.get(cursorKey));
	const sent = strings(cursor.sent);
	const looked = count(cursor.at);
	const start = Math.max(floor, looked - DAY);
	const found = await git([
		"log",
		"--branches",
		"--no-merges",
		"--no-ext-diff",
		"--no-textconv",
		"--fixed-strings",
		`--committer=<${email}>`,
		`--since=${new Date(start).toISOString()}`,
		"--numstat",
		"--format=%x00%H%x09%ct%x09%ce%x09%S%x09%s",
		"-n",
		"200",
	]);
	if (found.exitCode !== 0) return;
	const claude = strings(
		await $.store.get(`activity.claude.${project.localId}`),
	);
	const full = project.answer === "yes";
	const events: MemoryActivityEvent[] = [];
	for (const chunk of found.stdout.split("\0")) {
		const [head = "", ...numstat] = chunk.split("\n");
		const [sha = "", time = "", committer = "", ref = "", ...subject] =
			head.split("\t");
		if (!SHA.test(sha) || committer.toLowerCase() !== email.toLowerCase())
			continue;
		const byClaude = claude.some((short) => sha.startsWith(short));
		const mark = byClaude ? `${sha}c` : sha;
		if (sent.includes(`${sha}c`) || sent.includes(mark)) continue;
		let added = 0;
		let removed = 0;
		let files = 0;
		for (const row of numstat) {
			const changed = /^(\d+|-)\t(\d+|-)\t/.exec(row);
			if (!changed) continue;
			files++;
			added += Number(changed[1]) || 0;
			removed += Number(changed[2]) || 0;
		}
		const branch = ref.replace(/^refs\/heads\//, "");
		events.push({
			type: "commit",
			at: count(Number(time)) * 1000,
			sha,
			...(full && branch ? { branch: await line($, branch) } : {}),
			added,
			removed,
			files,
			...(full ? { subject: await line($, subject.join("\t")) } : {}),
			byClaude,
		});
		sent.push(mark);
	}
	await add($, project, events);
	await $.store.set(cursorKey, { at: now, sent: sent.slice(-SHAS_KEPT) });
}

/** Notes what can be read at any time: the limits, and the commits made since the last look. */
export async function look($: Api, open: string | undefined): Promise<void> {
	const project = await answered($, open);
	if (!project) return;
	// one that cannot be read does not cost the other
	await limits($, project).catch(() => {});
	await commits($, project).catch(() => {});
}
