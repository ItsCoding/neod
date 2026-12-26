// What the mod notes about the work in a folder answered Yes or "Only facts": tokens of each model request, limit readings, the
// owner's commits and the pull requests Claude ran `gh` for. It is queued in the plugin's store and sent by send.ts, after neod
// was asked about the folder. "Only facts" keeps numbers only: no subject, no branch, no address. No file name is ever noted.

import type { MemoryActivityEvent, MemoryPrAction } from "./memory.js";
import { cleanRemote } from "./memory-rows.js";
import { removeSecrets } from "./memory-secrets.js";
import {
	type Api,
	commitFloor,
	homesOf,
	inside,
	loadProjects,
	normalPath,
	type Project,
	randomId,
} from "./state.js";

const QUEUE = "activity.queue";
const QUEUE_MAX = 2_000;
/** How many reports there was no room for since neod last heard it. */
export const DROPPED = "activity.dropped";
const DAY = 86_400_000;
const LOOK_BACK = 30 * DAY;
const SHAS_KEPT = 500;
/** As much of a commit's id as tells it apart here. */
const ID_KEPT = 16;
const GIT_MS = 10_000;
/** How many commits one `git log` is asked for, and how often it is asked for more. */
const PAGE = 200;
const PAGES = 40;
/** A limit reading that stays the same is said again after this long: neod shows it with its time. */
const SAY_AGAIN_MS = 15 * 60_000;
/** A subject waits this long at the most; it is cut to what may leave only after the values of secrets are cut out of it. */
const SUBJECT_HELD = 2_000;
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
	/** The folder it was noted in; it goes by that folder's rules. */
	cwd: string;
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
	from?: string,
): Promise<void> {
	if (events.length === 0) return;
	const session = await $.session.id();
	const cwd = from ?? (await $.session.root());
	const more = events.map((event) => ({
		id: randomId(),
		localId: project.localId,
		session,
		cwd,
		event,
	}));
	let dropped = 0;
	await changeQueue($, (list) => {
		const all = [...list, ...more];
		// the oldest token counts go first: there are the most of them
		let over = all.length - QUEUE_MAX;
		dropped = Math.max(0, over);
		if (over <= 0) return all;
		const kept = all.filter((item) => {
			if (over <= 0 || item.event.type !== "usage") return true;
			over--;
			return false;
		});
		return kept.slice(-QUEUE_MAX);
	});
	if (dropped > 0)
		await $.store.set(DROPPED, count(await $.store.get(DROPPED)) + dropped);
}

/** The session's project, where its folder is answered Yes, or "Only facts" and neod takes it. */
async function answered(
	$: Api,
	open: string | undefined,
): Promise<Project | null> {
	if (!open) return null;
	const project = (await loadProjects($))[open];
	return project?.answer === "yes" ||
		(project?.answer === "facts" && project.taking)
		? project
		: null;
}

/**
 * What the session's cost has grown by since it was last read. It is read at every request, also of a folder that reports
 * nothing, so that what was spent before the Yes or somewhere else is never put on a request that does. Undefined where
 * nothing was read before, or Claude Code has no price for what was used.
 */
export async function spent(
	$: Api,
	rt: { spent?: number },
): Promise<number | undefined> {
	const cost = (await $.session.usage()).cost;
	if (!cost || !(cost.usd >= 0 && cost.usd <= 1_000_000)) return;
	// read and noted in one go: two requests that end together do not both count it
	const before = rt.spent;
	rt.spent = cost.usd;
	if (before === undefined) return;
	// it starts again at 0 after `/clear`
	const added = cost.usd >= before ? cost.usd - before : cost.usd;
	return cost.hasUnknownPrice && added <= 0 ? undefined : added;
}

/** The project the session works in now, and the folder in it (`workedIn`): what is noted counts to that one. */
interface At {
	localId: string | undefined;
	from?: string;
}

export async function stepped(
	$: Api,
	rt: { spent?: number },
	at: At,
	e: unknown,
	result: unknown,
): Promise<void> {
	const usage = object(object(result).usage);
	if (typeof usage.model !== "string") return;
	const cost = await spent($, rt);
	const project = await answered($, at.localId);
	if (!project) return;
	const { turnId, index, agentId } = object(e);
	await add(
		$,
		project,
		[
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
				...(cost === undefined ? {} : { cost }),
			},
		],
		at.from,
	);
}

/** What a Bash call did with git and `gh`, where Claude Code says so. */
export async function ran($: Api, at: At, result: unknown): Promise<void> {
	const did = object(object(object(result).result).gitOperation);
	const commit = object(did.commit);
	const pr = object(did.pr);
	if (typeof commit.sha !== "string" && typeof pr.number !== "number") return;
	const project = await answered($, at.localId);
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
	await add(
		$,
		project,
		[
			{
				type: "pr",
				at: await $.clock.now(),
				number: number as number,
				action: action as MemoryPrAction,
				...(address && project.answer === "yes" ? { url: address } : {}),
			},
		],
		at.from,
	);
}

/** The first 16 hex digits of the SHA-256 of a text. */
async function shortHash(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return [...new Uint8Array(digest).slice(0, 8)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

// one digest per account and process: reading the limits happens often
let hashed: { id: string; hash: string } | undefined;

/** The short hash of the account's id; "" where Claude Code names none. */
async function accountOf($: Api): Promise<string> {
	try {
		const id = (await $.session.identity()).accountId;
		if (!id) return "";
		if (hashed?.id === id) return hashed.hash;
		const hash = await shortHash(id);
		hashed = { id, hash };
		return hash;
	} catch {
		return "";
	}
}

/**
 * The limits as Claude Code last heard them: one reading per window and whole percent, and one that stays the same again
 * after a while.
 */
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
		const last = object(seen[kind]);
		if (last.mark === mark && at - count(last.at) < SAY_AGAIN_MS) continue;
		seen[kind] = { mark, at };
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

/**
 * A subject or branch name as it waits to be sent: one line, without known secrets. It is cut to what may leave only there,
 * after the values of the files of secrets are cut out: a value cut in half would not be found.
 */
async function line($: Api, text: string): Promise<string> {
	const one = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
	const clean = await $.session.redact(removeSecrets(one).text);
	return clean.slice(0, SUBJECT_HELD);
}

/** One commit as `git log` listed it. */
interface Listed {
	sha: string;
	/** The author time. */
	at: number;
	/** A hash of the author's address. */
	author: string;
	branch: string;
	subject: string;
	added: number;
	removed: number;
	files: number;
	byClaude: boolean;
}

interface Heard {
	nth: number;
	byClaude: boolean;
}

/** What neod heard before: by the start of the id, the commit's place and whether it heard that Claude made it. */
const marksOf = (marks: string[]) =>
	new Map<string, Heard>(
		marks.map((mark) => {
			const [id = "", nth, claude] = mark.split(":");
			return [id, { nth: count(Number(nth)), byClaude: claude === "c" }];
		}),
	);

/**
 * The place of each commit among the same author's commits of the same second, oldest first (`commits` in that order). What
 * neod heard keeps its place. A copy of one (the same subject, and neither comes before the other in the history) takes the
 * place of its original. Every other one takes the lowest free place, so no two different commits are folded into one.
 */
async function placesOf(
	commits: Listed[],
	heard: Map<string, Heard>,
	isAncestor: (older: string, newer: string) => Promise<boolean>,
): Promise<Map<string, number>> {
	const places = new Map<string, number>();
	const seconds = new Map<string, Listed[]>();
	const key = (c: Listed) => `${c.at} ${c.author}`;
	const take = (c: Listed, nth: number) => {
		places.set(c.sha, nth);
		const held = seconds.get(key(c));
		if (held) held.push(c);
		else seconds.set(key(c), [c]);
	};
	for (const c of commits) {
		const before = heard.get(c.sha.slice(0, ID_KEPT));
		if (before) take(c, before.nth);
	}
	for (const c of commits) {
		if (places.has(c.sha)) continue;
		const held = seconds.get(key(c)) ?? [];
		const at = (nth: number) => held.filter((o) => places.get(o.sha) === nth);
		let place: number | undefined;
		for (const original of held.filter((o) => o.subject === c.subject)) {
			const nth = places.get(original.sha) as number;
			let related = false;
			for (const other of at(nth))
				related ||=
					(await isAncestor(other.sha, c.sha)) ||
					(await isAncestor(c.sha, other.sha));
			if (related) continue;
			place = nth;
			break;
		}
		if (place === undefined) {
			place = 0;
			while (at(place).length > 0) place++;
		}
		take(c, place);
	}
	return places;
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
	// never from before the Yes, also where older sessions are sent, and told by when the work was written: a rebase
	// gives old work a new commit date
	const floor = Math.max(now - LOOK_BACK, commitFloor(project));
	if (floor > now) return;
	// each clone and worktree has its own history
	const cursorKey = `activity.git.${project.localId}:${normalPath(root)}`;
	const heard = marksOf(strings(object(await $.store.get(cursorKey)).sent));
	const claude = strings(
		await $.store.get(`activity.claude.${project.localId}`),
	);
	const full = project.answer === "yes";
	// most are written under one address
	const authors = new Map<string, string>();
	const authorOf = async (address: string) => {
		const known = authors.get(address);
		if (known !== undefined) return known;
		const hash = await shortHash(address);
		authors.set(address, hash);
		return hash;
	};
	const listed: Listed[] = [];
	let size = PAGE;
	let skip = 0;
	for (let page = 0; page < PAGES; page++) {
		const found = await git([
			"log",
			"--branches",
			"--no-merges",
			"--no-ext-diff",
			"--no-textconv",
			"--fixed-strings",
			"--topo-order",
			`--committer=<${email}>`,
			// all of them each time: a commit's place is counted among those of its second
			`--since=${new Date(floor).toISOString()}`,
			"--numstat",
			"--format=%x00%H%x09%at%x09%ae%x09%ce%x09%S%x09%s",
			"-n",
			String(size),
			`--skip=${skip}`,
		]);
		if (found.exitCode !== 0) return;
		const chunks = found.stdout.split("\0").filter(Boolean);
		// what was cut off is asked for again: its last commit is half there
		const cut = found.isStdoutTruncated === true;
		if (cut) chunks.pop();
		if (cut && chunks.length === 0) {
			// not even one fits: fewer at a time, and a single commit too large for it is passed over
			if (size > 1) size = Math.max(1, size >> 2);
			else skip += 1;
			continue;
		}
		for (const chunk of chunks) {
			const [head = "", ...numstat] = chunk.split("\n");
			const [
				sha = "",
				time = "",
				author = "",
				committer = "",
				ref = "",
				...subject
			] = head.split("\t");
			if (!SHA.test(sha) || committer.toLowerCase() !== email.toLowerCase())
				continue;
			const at = count(Number(time)) * 1000;
			if (at < floor) continue;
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
			listed.push({
				sha,
				at,
				author: await authorOf(author.toLowerCase()),
				branch: ref.replace(/^refs\/heads\//, ""),
				subject: subject.join("\t"),
				added,
				removed,
				files,
				byClaude: claude.some((short) => sha.startsWith(short)),
			});
		}
		if (!cut && chunks.length < size) break;
		skip += chunks.length;
	}
	// listed newest first, numbered and sent oldest first: of an old commit and its rewrite neod keeps the one it got last
	listed.reverse();
	const places = await placesOf(listed, heard, async (older, newer) => {
		const asked = await git(["merge-base", "--is-ancestor", older, newer]);
		// anything but a clear no keeps the two apart
		return asked.exitCode !== 1;
	});
	const events: MemoryActivityEvent[] = [];
	const marks: string[] = [];
	for (const commit of listed) {
		const { sha, branch, subject, byClaude } = commit;
		const nth = places.get(sha) ?? 0;
		const before = heard.get(sha.slice(0, ID_KEPT));
		marks.push(
			`${sha.slice(0, ID_KEPT)}:${nth}${byClaude || before?.byClaude ? ":c" : ""}`,
		);
		if (before && (before.byClaude || !byClaude)) continue;
		events.push({
			type: "commit",
			at: commit.at,
			author: commit.author,
			nth,
			sha,
			...(full && branch ? { branch: await line($, branch) } : {}),
			added: commit.added,
			removed: commit.removed,
			files: commit.files,
			...(full ? { subject: await line($, subject) } : {}),
			byClaude,
		});
	}
	await add($, project, events, root);
	await $.store.set(cursorKey, { sent: marks });
}

/** Notes what can be read at any time: the limits, and the commits made since the last look. */
export async function look($: Api, open: string | undefined): Promise<void> {
	const project = await answered($, open);
	if (!project) return;
	// one that cannot be read does not cost the other
	await limits($, project).catch(() => {});
	await commits($, project).catch(() => {});
}
