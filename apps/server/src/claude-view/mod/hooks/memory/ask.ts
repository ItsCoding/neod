// The memory part of the mod: its hooks, and the question whether neod remembers a project. Without an address and a token it
// registers nothing. No hook here waits for neod or for the owner: Claude Code's work goes on behind all of it.

import { ran, spent, stepped } from "./activity.js";
import { counted, counting, SAYS, SWITCH, saidCounts } from "./counts.js";
import { hintFor } from "./file-hint.js";
import {
	floorOf,
	loadPlaces,
	lookAtPlaces,
	markOf,
	type Seen,
	seenAt,
	standingOf,
	updatePlaces,
} from "./folders.js";
import type { MemoryAnswer } from "./memory.js";
import {
	agentEnded,
	cancelPause,
	compacted,
	noteBeforeCompaction,
	noteDue,
	retryLater,
	sessionEnded,
	turnEnded,
	turnStarted,
} from "./notes.js";
import { choose } from "./question.js";
import { logFiles } from "./rows.js";
import {
	countWaiting,
	later,
	newRuntime,
	post,
	REFUSED,
	type Runtime,
	seeApp,
	send,
	sendPiece,
	sync,
	workedIn,
} from "./send.js";
import {
	type Api,
	forgetCursors,
	HOLD_MS,
	identify,
	inside,
	isHeld,
	loadProjects,
	MONTHS,
	mayLeave,
	memoryConfig,
	newEnough,
	normalPath,
	type Project,
	parentOf,
	randomId,
	stopped,
	updateProjects,
} from "./state.js";
import { askAhead, startContext, tellRow } from "./summary.js";
import {
	type Applied,
	answered,
	byTool,
	type Held,
	loadWaiting,
	lookAt,
	runTool,
	statusReply,
	TOOL_COMMAND,
	type Waiting,
} from "./tool.js";
import { callTool, offerTools, rememberCommand } from "./tools.js";

const SEND_AFTER_TURN_MS = 2_000;
/** A compaction waits no longer than this for what is added to it. */
const COMPACT_MS = 2_000;

const ANSWERS = [
	{
		answer: "yes",
		label: "Yes",
		hint: "Messages, answers, commands and file changes. Files only read: the name. Commands that reach another folder: the program’s name. Known secrets and what .env and key files hold are cut here first; this finds much, not everything. With “Draw facts” on in neod, they also go to Anthropic. Also token counts, limits, commits and pull requests.",
	},
	{
		answer: "facts",
		label: "Only facts, no full conversation",
		hint: "neod draws short facts from each session with your Assistant key, then deletes the conversation, and keeps numbers about the work (tokens, limits, commits, pull request numbers). Nothing is sent before “Draw facts” is on in neod.",
	},
	{
		answer: "no",
		label: "No",
		hint: "No conversation from this project is sent.",
	},
	{ answer: "later", label: "Ask later", hint: "Asked again next time." },
] as const;

const question = (
	title: string,
	body: string[],
	options: readonly { label: string; hint: string }[],
) =>
	[title, ...body, "", ...options.map((o) => `${o.label}: ${o.hint}`)].join(
		"\n",
	);

const CHANGE = "Change it any time in neod: Memory, Projects.";
/** While this shows, an answer just chosen is not in effect. */
const QUIET =
	"neod will remember this project from now on. /neo-memory to undo.";
/** While a question is still open there is no minute to count yet. */
const OPEN = Number.MAX_SAFE_INTEGER;

const rank = (answer: MemoryAnswer | null) =>
	answer === "yes" ? 2 : answer === "facts" ? 1 : 0;

/** Keeps what stood before an answer that lets more leave, so that it can be undone. */
function hold(project: Project): void {
	const { answer, older, since, saidAt, pending, described, yesAt } = project;
	project.held = {
		until: OPEN,
		before: project.held?.before ?? {
			answer,
			older,
			since,
			saidAt,
			pending,
			described,
			yesAt,
		},
	};
}

function span(from: number, to: number): string {
	const a = new Date(from);
	const b = new Date(to);
	const day = (d: Date, year: boolean) =>
		`${d.getDate()} ${MONTHS[d.getMonth()]}${year ? ` ${d.getFullYear()}` : ""}`;
	if (day(a, true) === day(b, true)) return day(b, true);
	return `${day(a, a.getFullYear() !== b.getFullYear())} to ${day(b, true)}`;
}

/** The second question, after a Yes: the sessions that were there before. Returns how many of them are to be sent. */
async function askOlder($: Api, rt: Runtime, localId: string): Promise<number> {
	const project = (await loadProjects($))[localId];
	// neod may have answered in the meantime (a project blocked for all computers), or hold this one back
	if (project?.answer !== "yes" || rt.server.get(localId)?.heldBack) return 0;
	const current = await $.session.id();
	const files = [];
	const places = await loadPlaces($);
	/** What was written before, in a folder where something else stood then, is not this project's. */
	let floor = 0;
	for (const dir of project.dirs) {
		const from = floorOf(places, project.startedIn?.[dir] ?? "/");
		floor = Math.max(floor, from);
		for (const file of await logFiles($, dir, current))
			if (!file.lane && !file.current && file.size > 0 && file.mtimeMs >= from)
				files.push(file);
	}

	let older = false;
	if (files.length > 0) {
		const count = files.length;
		const times = files.map((f) => f.mtimeMs);
		const size = files.reduce((sum, f) => sum + f.size, 0);
		const options = [
			{
				label: `Yes, send ${count === 1 ? "this session" : `these ${count} sessions`}`,
				hint: "In the background. Secrets are removed the same way.",
			},
			{
				label: "No, only from now on",
				hint: "They stay on this computer.",
			},
		];
		const picked = await choose(
			$,
			question(
				"Send the older sessions too?",
				[
					`There ${count === 1 ? "is 1 older session" : `are ${count} older sessions`} of this project on this computer.`,
					`${span(Math.min(...times), Math.max(...times))} · ${size < 1_000_000 ? "less than 1" : Math.round(size / 1_000_000)} MB`,
					...(project.wasNo
						? [
								"This is everything written before your Yes.",
								"This includes what was written while you had said No.",
							]
						: [
								"This is everything written before your Yes, also while the answer was No or Only facts.",
							]),
					...(floor > 0
						? [
								`A folder came to this project on ${span(floor, floor)}: what was written there before is not among them and stays here.`,
							]
						: []),
				],
				options,
			),
			options.map((o) => o.label),
		);
		if (picked === null) return 0;
		// Esc is no
		older = picked === 0;
	}
	await updateProjects($, (all) => {
		const mine = all[localId];
		if (mine?.answer !== "yes") return;
		if (older && mine.older !== true) hold(mine);
		mine.older = older;
		if (older) mine.since = 0;
		mine.pending = true;
	});
	if (older) await forgetCursors($, localId);
	await sync($, rt);
	const mine = (await loadProjects($))[localId];
	const waits = !!mine && isHeld(mine, await $.clock.now());
	if (!waits) $.ui.log("✓ neod remembers this project from now on.");
	if (files.length > 0 && !older)
		$.ui.log("✓ Older sessions stay on this computer.");
	const count = older ? files.length : 0;
	if (!waits) {
		logOlder($, count);
		$.ui.log(CHANGE);
	}
	return count;
}

function logOlder($: Api, count: number): void {
	if (count > 0)
		$.ui.log(
			`✓ Sending ${count} older ${count === 1 ? "session" : "sessions"} in the background.`,
		);
}

/** The minute is over: what was chosen is in effect, unless it was undone or chosen again meanwhile. */
async function release(
	$: Api,
	rt: Runtime,
	localId: string,
	until: number,
	older: number,
): Promise<void> {
	try {
		const project = (await loadProjects($))[localId];
		if (project?.held?.until !== until) return;
		await updateProjects($, (all) => {
			const mine = all[localId];
			if (mine?.held?.until === until) delete mine.held;
		});
		if (project.answer === "yes" && (await mayLeave($))) {
			$.ui.log("✓ neod remembers this project from now on.");
			logOlder($, older);
			$.ui.log(CHANGE);
		}
		await send($, rt);
	} catch {
		// never anything Claude Code would notice
	}
}

/** After the last question: an answer that lets more leave waits a minute, in which `/neo-memory` undoes it. */
async function settle(
	$: Api,
	rt: Runtime,
	localId: string,
	older: number,
): Promise<void> {
	const until = (await $.clock.now()) + HOLD_MS;
	let waits = false;
	await updateProjects($, (all) => {
		const mine = all[localId];
		waits = mine?.held !== undefined;
		if (mine?.held) mine.held.until = until;
	});
	if (!waits) return;
	$.ui.log(QUIET);
	$.clock.after(HOLD_MS, () => {
		void release($, rt, localId, until, older);
	});
}

/** Takes back an answer still waiting; true where there was one. */
async function undo($: Api, localId: string): Promise<boolean> {
	const now = await $.clock.now();
	let undone = false;
	await updateProjects($, (all) => {
		const mine = all[localId];
		undone = false;
		if (!mine?.held || !isHeld(mine, now)) return;
		const { before } = mine.held;
		// nothing before it: neod learns "Ask later", and nothing else of the answer
		Object.assign(mine, before, {
			answer: before.answer ?? "later",
			pending: before.answer === null || before.pending,
		});
		delete mine.held;
		undone = true;
	});
	return undone;
}

/** What an earlier record of the folder had not sent yet: it is not dropped without a word. */
const leftBehind = (count: number): string =>
	count === 1
		? "1 message from before waits here. It is not sent, whatever you answer."
		: `${count} messages from before wait here. They are not sent, whatever you answer.`;

/** The first question. `again`: asked for with /neo-memory, where Esc leaves the answer as it is. */
async function askProject(
	$: Api,
	rt: Runtime,
	localId: string,
	again: boolean,
): Promise<number> {
	const project = (await loadProjects($))[localId];
	if (!project) return 0;
	const counts = await counting($);
	const options = ANSWERS.map((a) =>
		a.answer === "no" && counts ? { ...a, hint: `${a.hint} ${SAYS}` } : a,
	);
	const picked = await choose(
		$,
		question(
			"Remember this project in neod?",
			[
				await shownAs($, project),
				...(project.repository
					? [
							"Your answer counts in every folder of this repository on this computer.",
						]
					: []),
				...(project.left ? [leftBehind(project.left)] : []),
				"neod is your own server. It would keep this project’s conversations so that you can search them later.",
				"Until you answer, neod only knows the folder’s name.",
				"Work projects may have rules against storing them privately.",
			],
			options,
		),
		options.map((a) => a.label),
	);
	if (picked === null || (picked === "esc" && again)) return 0;
	const answer = picked === "esc" ? "later" : ANSWERS[picked]?.answer;
	if (!answer) return 0;
	const now = await $.clock.now();
	await updateProjects($, (all) => {
		const mine = all[localId];
		if (!mine) return;
		const before = mine.answer;
		if (rank(answer) > rank(before)) hold(mine);
		// what lets no more leave works at once
		else delete mine.held;
		// "Only facts" starts anew: from when neod next takes it
		if (answer !== before) delete mine.taking;
		// what was written before the Yes stays here
		if (answer === "yes" && before !== "yes") {
			mine.since = now;
			mine.saidAt = now;
		}
		if (answer !== before || (answer !== "yes" && answer !== "facts")) {
			// older sessions are asked about again under each Yes
			mine.older = null;
			delete mine.yesAt;
		}
		mine.answer = answer;
		mine.answeredAt = now;
		mine.pending = true;
		mine.described = false;
		if (answer !== "later") delete mine.left;
	});
	await sync($, rt);
	if (answer === "yes") {
		if ((await loadProjects($))[localId]?.older === true) return 0;
		return askOlder($, rt, localId);
	}
	if (answer === "facts") {
		$.ui.log("✓ Saved: only facts.");
		$.ui.log(
			"Sessions are sent from when “Draw facts” is on in neod, with numbers about the work. It draws short facts with your Assistant key and deletes the conversation.",
		);
		$.ui.log(CHANGE);
	} else if (answer === "no") {
		$.ui.log("✓ Saved: no. No conversation from this project is sent.");
		// asked again: the hello after the answer has said whether neod counts
		if (await counting($)) {
			$.ui.log(`${SAYS} ${SWITCH}`);
			await saidCounts($);
		}
		$.ui.log(CHANGE);
	} else {
		$.ui.log(
			"Until you answer, neod only knows the folder’s name. You are asked again next time you start Claude Code here.",
		);
		$.ui.log("You can also answer in neod: Memory, Projects.");
	}
	return 0;
}

/**
 * The line that says which folder is meant. Where this session's dialogs are passed on to neod (approvals switched on for it on
 * a machine neod looks after), the name only: a path is not told before a Yes.
 */
async function shownAs($: Api, project: Project): Promise<string> {
	const home = (await $.env.get("HOME")) ?? "";
	const armed = await $.fs
		.exists(
			`${home}/.local/state/neo/claude/approve/arm/${await $.session.id()}`,
		)
		.catch(() => false);
	return armed ? project.name : project.label;
}

/** Waits for a dialog's turn, then asks what is still open about a project. */
async function ask(
	$: Api,
	rt: Runtime,
	localId: string,
	again: boolean,
	tries = 0,
): Promise<void> {
	try {
		if (rt.asking) return;
		// a dialog over a half typed message would take its keys
		if (!again && (await $.prompt.read()).text !== "") {
			if (tries < 300)
				$.clock.after(2_000, () => {
					void ask($, rt, localId, again, tries + 1);
				});
			return;
		}
		if (!(await mayLeave($))) return;
		const project = (await loadProjects($))[localId];
		if (!project) return;
		rt.asking = true;
		try {
			const first =
				again || project.answer === null || project.answer === "later";
			if (!first && project.left) {
				$.ui.log(
					`neod memory: ${leftBehind(project.left).replace(", whatever you answer", "")}`,
				);
				await updateProjects($, (all) => {
					delete all[localId]?.left;
				});
			}
			if (first || (project.answer === "yes" && project.older === null)) {
				const older = first
					? await askProject($, rt, localId, again)
					: await askOlder($, rt, localId);
				await settle($, rt, localId, older);
			}
		} finally {
			rt.asking = false;
		}
		await send($, rt);
	} catch {
		// never anything Claude Code would notice
	}
}

/**
 * The record of the session's project, made where `create` allows it. A folder belongs to one project at a time, so that one
 * that became a repository is not judged by its old answer.
 */
async function record(
	$: Api,
	rt: Runtime,
	create: boolean,
	/** A folder the `neod` command names, with the folders of its conversations; else the session's. */
	at?: { start: string; dirs: readonly string[]; id?: string },
): Promise<string | undefined> {
	const identity = await identify($, at?.start);
	const found = at
		? at.dirs
		: [parentOf((await $.session.info()).transcriptPath)];
	const own = found.filter((dir) => dir.length > 1);
	const started = at?.start ?? (await $.session.root());
	const now = await $.clock.now();
	const places = await loadPlaces($);
	const seen = new Map<string, Seen | null>();
	/** Folders where something else stood before, by what is known. */
	const replaced = new Set<string>();
	for (const root of identity.roots) {
		const was = places[root]?.mark;
		const found = await seenAt($, root, was);
		if (found?.unread !== undefined) continue;
		seen.set(root, found);
		const here = rt.here.has(root);
		if (was && standingOf(was, found, { here, started: rt.started }) !== "same")
			replaced.add(root);
	}
	const isReplaced = replaced.has(identity.roots[0] as string);
	const projects = await loadProjects($);
	const known = Object.values(projects).find((p) => p.key === identity.key);
	// nobody can be asked: what is known of the folder stays as it is, and so nothing of it is sent
	if (!create && isReplaced && !(known && identity.repository)) {
		rt.open = undefined;
		return undefined;
	}
	/** From when on what is written there is this record's: where something else stood, or where an earlier Yes covers a new path. */
	const floors = new Map<string, number>();
	const isNew = (root: string) =>
		known?.answer === "yes" && !known.roots.includes(root);
	for (const root of seen.keys())
		if (replaced.has(root) || isNew(root))
			floors.set(root, rt.here.has(root) ? now : Math.min(now, rt.started));
	const waiting = await countWaiting($, projects, floors);
	let localId: string | undefined;
	await updateProjects($, (all) => {
		let left = waiting;
		let mine = Object.values(all).find((p) => p.key === identity.key);
		// a folder is told by its path only: where something else stands there now, the answer was not for this one
		if (mine && !identity.repository && isReplaced) {
			mine.key = `${mine.key}#${mine.localId}`;
			mine = undefined;
		}
		const here = new Set(identity.roots.map(normalPath));
		// a folder of its own inside a recorded one is noted also where nobody can be asked (a renamed folder that was
		// answered No, say): unanswered, it does not go with the outer one's Yes
		const inner = Object.values(all).some((p) =>
			p.roots.some((root) =>
				identity.roots.some(
					(r) => inside(r, root) && normalPath(r) !== normalPath(root),
				),
			),
		);
		if (!mine && (create || inner)) {
			mine = {
				...identity,
				localId: at?.id && !all[at.id] ? at.id : randomId(),
				dirs: [],
				answer: null,
				older: null,
				revision: 0,
				pending: false,
				described: false,
				...(create ? {} : { quiet: true }),
				since: rt.started,
				used: now,
			};
			all[mine.localId] = mine;
		}
		// a folder belongs to one project at a time, so that an old Yes does not go on for what became another one. Where no
		// record takes it over, what was written there waits for one.
		for (const other of Object.values(all)) {
			const isHere = (r: string) => here.has(normalPath(r));
			if (other === mine || !other.roots.some(isHere)) continue;
			// not said yet, as nobody answered there
			if (mine && other.left) {
				left += other.left;
				delete other.left;
			}
			const parted = (other.parted ?? []).filter((r) => !isHere(r));
			if (mine) other.roots = other.roots.filter((r) => !isHere(r));
			else parted.push(...other.roots.filter(isHere));
			if (parted.length > 0) other.parted = parted;
			else delete other.parted;
		}
		if (!mine) return;
		const parted = (mine.parted ?? []).filter((r) => !here.has(normalPath(r)));
		if (parted.length > 0) mine.parted = parted;
		else delete mine.parted;
		if (left > 0) mine.left = (mine.left ?? 0) + left;
		if (create) delete mine.quiet;
		Object.assign(mine, {
			name: identity.name,
			label: identity.label,
			repository: identity.repository,
			folder: identity.folder,
			roots: [...new Set([...mine.roots, ...identity.roots])],
			...(own.length > 0
				? {
						startedIn: {
							...mine.startedIn,
							...Object.fromEntries(own.map((dir) => [dir, started])),
						},
					}
				: {}),
			dirs: [...new Set([...mine.dirs, ...own])],
			used: now,
		});
		localId = mine.localId;
	});
	// (after the projects: cut off in between, the folder is found replaced once more)
	await updatePlaces($, (all) => {
		for (const [root, found] of seen) {
			const since = floors.get(root) ?? all[root]?.since;
			all[root] = {
				mark: markOf(found),
				...(since === undefined ? {} : { since }),
			};
		}
	});
	// a folder the neod command names is not the one this session works in
	if (!at) {
		for (const root of identity.roots) rt.here.add(root);
		rt.open = localId;
	}
	return localId;
}

/** How strict an answer is: No over Only facts over Yes. "Ask later", given after a list was made, holds too. */
const STRICT = { no: 3, later: 3, facts: 2, yes: 1 } as const;

const changedSince = (project: Project, item: Held, madeAt: number) =>
	project.answer !== item.was || (project.answeredAt ?? 0) > madeAt;

/** A list never loosens an answer given after it was made. */
const loosens = (project: Project, item: Held, madeAt: number) =>
	project.answer === "no" ||
	(changedSince(project, item, madeAt) &&
		project.answer !== null &&
		STRICT[item.answer] < STRICT[project.answer]);

const sorted = (paths: readonly string[]) => [...paths].sort().join("\n");

/**
 * Takes one ticked folder over, as a Yes at the question would, without the minute to undo: the click in neod was the second
 * look. Undefined: the folder is not what was ticked, is now left out, or was answered more strictly meanwhile.
 */
async function takeHeld(
	$: Api,
	rt: Runtime,
	madeAt: number,
	item: Held,
): Promise<string | undefined> {
	const before = await loadProjects($);
	const seen = await lookAt($, before, item.path);
	if (seen.left || seen.key !== item.key) return;
	if (sorted(seen.roots) !== sorted(item.roots)) return;
	for (const [root, was] of Object.entries(item.marks)) {
		const found = await seenAt($, root, was);
		if (standingOf(was, found, { here: false, started: madeAt }) !== "same")
			return;
	}
	const known = Object.values(before).find((p) => p.key === item.key);
	if (known && loosens(known, item, madeAt)) return;
	const at = { start: item.path, dirs: item.dirs, id: item.id };
	const localId = await record($, rt, true, at);
	if (!localId) return;
	const now = await $.clock.now();
	let older = false;
	let taken = false;
	await updateProjects($, (all) => {
		const mine = all[localId];
		older = false;
		taken = false;
		if (!mine || loosens(mine, item, madeAt)) return;
		taken = true;
		const changed = changedSince(mine, item, madeAt);
		delete mine.held;
		if (mine.answer !== item.answer) {
			delete mine.taking;
			if (item.answer === "yes") {
				// what was written before stays here, unless the older ones were ticked
				mine.since = now;
				mine.saidAt = now;
			}
			mine.older = null;
			delete mine.yesAt;
			delete mine.left;
			mine.answer = item.answer;
			mine.described = false;
			mine.pending = true;
		}
		// "only from now on", said after the list was made, stays
		if (
			item.answer === "yes" &&
			mine.older !== true &&
			(mine.older === null || !changed)
		) {
			older = item.older;
			mine.older = item.older;
			if (item.older) mine.since = 0;
			mine.pending = true;
		}
	});
	if (older) await forgetCursors($, localId);
	return taken ? localId : undefined;
}

interface Taken {
	/** Projects neod has the answer of, and ones it could not be told of yet. */
	applied: number;
	unsent: number;
	/** Ticked folders not taken over. */
	skipped: number;
	/** Of those neod has: the ids whose claude-mem notes the list announced. */
	took: string[];
}

async function applyList($: Api, rt: Runtime, list: Waiting): Promise<Taken> {
	// what neod has heard since counts before the list does
	await sync($, rt);
	const taken = new Set<string>();
	const noted = new Set<string>();
	let skipped = 0;
	for (const item of list.items) {
		// one folder that fails does not stop the others
		const localId = await takeHeld($, rt, list.at, item).catch(() => undefined);
		if (!localId) {
			skipped++;
			continue;
		}
		taken.add(localId);
		if (item.answer === "yes" && item.older && item.notes !== 0)
			noted.add(localId);
	}
	const waiting = async () => {
		const projects = await loadProjects($);
		return [...taken].filter((id) => projects[id]?.pending);
	};
	// neod takes so many folders in one hello: until it has every answer, or nothing more gets through
	let left = await waiting();
	while (left.length > 0) {
		if ((await sync($, rt)) !== "ok") break;
		const still = await waiting();
		const moved = still.length < left.length;
		left = still;
		if (!moved) break;
	}
	left = await waiting();
	return {
		applied: taken.size - left.length,
		unsent: left.length,
		skipped,
		took: [...noted].filter((id) => !left.includes(id)),
	};
}

/**
 * Asks neod after the list that waits, and takes it over once confirmed. Only the neod command's own run does this: never a
 * session somebody works in.
 */
async function applyWaiting($: Api, rt: Runtime): Promise<Applied> {
	const list = await loadWaiting($);
	if (!list) return { state: "none" };
	const reply = await post($, rt, "list", { v: 1, id: list.id });
	if (reply.why !== "ok") return { state: "waiting", why: reply.why };
	const state = String(reply.data.state);
	if (state === "waiting") return { state };
	if (state !== "confirmed") {
		await $.store.delete("list");
		return { state };
	}
	const { took, ...counts } = await applyList($, rt, list);
	if (took.length > 0) {
		const told = await post($, rt, "list", { v: 1, id: list.id, took });
		// the next run says it again: taking a list over a second time changes nothing
		if (told.why === "away" || told.why === "wait")
			return { state, why: told.why, ...counts };
	}
	// kept while neod lacks an answer: the notes of that folder are named to it only after that
	if (counts.unsent > 0) return { state, ...counts };
	await $.store.delete("list");
	return { state, ...counts };
}

/** One request of the `neod` command. */
async function toolCommand(
	$: Api,
	rt: Runtime,
	args: unknown,
): Promise<string> {
	const said = await runTool($, rt, args);
	if (typeof said === "string") return said;
	try {
		const list = await applyWaiting($, rt);
		if (said.want === "status") return await statusReply($, list);
		if (said.want === "check") return answered({ ok: true, ...list });
		const piece = await sendPiece($, rt, PIECE_MS, new Set(said.skip));
		return answered({ ok: true, list: list.state, ...piece });
	} catch {
		return answered({ ok: false, why: "error" });
	}
}

/** For how long at most a turn is followed, and how often it is looked at. */
const WATCH_MS = 2_000;
const WATCHES = 1_800;

/**
 * While a turn runs in a folder that no git tells apart, it is looked at again and again: what Claude changes there step by step is
 * the same folder still, and what another one put in its place is not.
 */
async function watch(
	$: Api,
	rt: Runtime,
	turn: string | undefined,
	left = WATCHES,
): Promise<void> {
	try {
		if (rt.turn !== turn) return;
		await lookAtPlaces($, [...rt.here], () => true, rt.started);
		const places = await loadPlaces($);
		const plain = [...rt.here].some((root) => {
			const mark = places[root]?.mark;
			return mark && mark.origin === undefined && mark.head === undefined;
		});
		if (plain && turn !== undefined && left > 0)
			$.clock.after(WATCH_MS, () => {
				void watch($, rt, turn, left - 1);
			});
	} catch {
		// never anything Claude Code would notice
	}
}

/** Lets `work` run on after `ms`. */
async function atMost($: Api, work: Promise<unknown>, ms: number) {
	let timer: { cancel: () => void } | undefined;
	await Promise.race([
		work.catch(() => {}),
		new Promise<void>((resolve) => {
			timer = $.clock.after(ms, resolve);
		}),
	]);
	timer?.cancel();
}

/** What runs after each sending: the note that is due, if one is. */
function noteAfterSending($: Api, rt: Runtime): void {
	rt.noting.sent = () => {
		void noteDue($, rt);
	};
}

function pause($: Api, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		$.clock.after(ms, resolve);
	});
}

/** `heard`: called once the session has what neod says for its folder, or will not have it. */
async function boot(
	$: Api,
	rt: Runtime,
	interactive: boolean,
	tries = 0,
	heard: () => void = () => {},
): Promise<void> {
	try {
		rt.interactive = interactive;
		noteAfterSending($, rt);
		// Claude Code may not know yet which data rules apply
		if (!(await mayLeave($))) {
			// often a moment at first; where it never says so, a quiet look once a minute
			$.clock.after(tries < 12 ? 5_000 : 60_000, () => {
				void boot($, rt, interactive, tries + 1);
			});
			return heard();
		}
		// where nobody can answer no folder is newly recorded, and nothing is asked
		const localId = await record($, rt, interactive);
		rt.booted = true;
		if (localId && !interactive) {
			// what neod says for the folder, and the tools, before anything else is sent
			await sync($, rt);
			await offerTools($, rt);
		}
		heard();
		if (!localId || !interactive) return await send($, rt);
		// the summary of a session that was not written when it ended is written now
		rt.noting.atStart = true;
		// the app may have the answer already
		await atMost($, sync($, rt), 3_000);
		const project = (await loadProjects($))[localId];
		// other approved projects do not wait for this one's answer
		void send($, rt);
		if (!project) return;
		await offerTools($, rt);
		await ask($, rt, localId, false);
		await offerTools($, rt);
	} catch {
		// never anything Claude Code would notice
		heard();
	}
}

/** The whole wait for neod where nobody is at the prompt: at the session's start and at its first prompt together. */
const UNATTENDED_MS = 2_000;
/** How often it is looked whether Claude Code has said which data rules apply. */
const LOOK_MS = 100;

/** Whether this computer holds a Yes for the folder the session starts in, by what it has written down. */
async function holdsYes($: Api): Promise<boolean> {
	const identity = await identify($);
	const here = new Set(identity.roots.map(normalPath));
	return Object.values(await loadProjects($)).some(
		(project) =>
			project.answer === "yes" &&
			(project.key === identity.key ||
				project.roots.some((root) => here.has(normalPath(root)))),
	);
}

/** Until Claude Code has said which data rules apply nothing is sent, so that is waited for first. */
async function bootUnattended(
	$: Api,
	rt: Runtime,
	inTime: () => boolean,
): Promise<void> {
	// only for what is still to be said: every other reason to send nothing stands
	while (inTime() && (await $.session.info()).dataRules === undefined)
		await pause($, LOOK_MS);
	await new Promise<void>((resolve) => {
		void boot($, rt, false, 0, resolve);
	});
}

/**
 * A session nobody sits at has its prompt at once: neod is heard while the session starts, or the session goes on without
 * memory.
 */
async function startUnattended($: Api, rt: Runtime): Promise<void> {
	// nothing is given without a Yes: where this computer holds none for the folder, there is nothing to wait for
	if (!(await holdsYes($).catch(() => true))) {
		rt.waitLeft = 0;
		void boot($, rt, false);
		return;
	}
	const from = await $.clock.now();
	let waiting = true;
	const booted = bootUnattended($, rt, () => waiting);
	await atMost($, booted, UNATTENDED_MS);
	waiting = false;
	rt.waitLeft = Math.max(0, UNATTENDED_MS - ((await $.clock.now()) - from));
	// no wait left: what neod answers from now on is asked for then, and given at the first prompt if it is there
	if (rt.waitLeft === 0)
		void booted.then(() => askAhead($, rt)).catch(() => {});
}

async function askAgain($: Api, rt: Runtime): Promise<string> {
	try {
		const reason = await stopped($);
		const localId = await record($, rt, reason === null);
		// taking back comes first, and also where nothing can be sent
		const undone = !!localId && (await undo($, localId));
		const took = "neod memory: undone, nothing of that answer was sent.";
		if (reason) return undone ? `${took} ${reason}` : reason;
		if (rt.refused) return undone ? `${took} ${REFUSED}` : REFUSED;
		rt.booted = true;
		if (!localId) return "neod memory: nothing to ask here.";
		if (undone) void send($, rt);
		if (rt.asking)
			return undone ? took : "neod memory: the question is already open.";
		void ask($, rt, localId, true);
		return undone
			? `${took} Asking again.`
			: "neod memory: asking about this project.";
	} catch {
		return "neod memory: that did not work. Try again.";
	}
}

type Next = (e: unknown) => unknown;
export type On = (
	event: string,
	matcher: Record<string, unknown>,
	handler: ($: Api, e: never, next: Next) => unknown,
) => unknown;

// Every event here has a hook of the bridge (register.ts) already: a second one needs a matcher, and these match everything.
/** How long one piece of an import sends before the command is told how far it is. */
const PIECE_MS = 20_000;

const TOOL = {
	name: TOOL_COMMAND,
	description: "Used by the neod command",
	immediate: true,
} as const;

/** Not connected: the `neod` command still gets an answer, so that its call never goes to the model. */
function registerUnconnected(on: On): void {
	on(
		"session.start",
		{ isInteractive: [true, false] },
		async ($, e: unknown, next) => {
			try {
				await $.command.register(TOOL);
			} catch {
				// an engine without it
			}
			return next(e);
		},
	);
	on("command.run", { command: "neo-tool" }, async () => ({
		text: answered({ ok: false, why: "not-connected" }),
	}));
}

export function registerMemory(on: On, options: unknown): void {
	const config = memoryConfig(options);
	if (!config) {
		// an address and no usable access: the neod command, which finds the address, gets an answer
		if ((options as { memory_url?: unknown } | undefined)?.memory_url)
			registerUnconnected(on);
		return;
	}
	const rt = newRuntime(config);

	on(
		"session.start",
		{ isInteractive: [true, false] },
		async ($, e: { isInteractive?: boolean; surface?: unknown }, next) => {
			try {
				await $.command.register(TOOL);
			} catch {
				// memory starts all the same
			}
			try {
				if (await byTool($)) {
					// the neod command's own session: nothing is noted, asked or sent but what it asks for
					rt.started = await $.clock.now();
				} else if (await newEnough($)) {
					rt.started = await $.clock.now();
					// what a session that is taken up again cost before
					await spent($, rt).catch(() => {});
					await $.command.register({
						name: "neo-memory",
						description: "Ask again whether neod remembers this project",
						immediate: true,
					});
					await $.command.register({
						name: "neo-remember",
						description: "Keep one thing in neod’s memory for this project",
						argumentHint: "<what to remember>",
						immediate: true,
					});
					const person = e.isInteractive === true && e.surface !== null;
					// an app may draw a session no person is at a terminal of
					if (!person) await seeApp($, rt);
					if (person || rt.app) void boot($, rt, person);
					else await startUnattended($, rt);
				}
			} catch {
				// an engine without one of these: no memory, no error
			}
			return next(e);
		},
	);

	on(
		"turn.start",
		{ turnId: /(?:)/ },
		async ($, e: { turnId: string; agentId?: string }, next) => {
			if (rt.booted && e.agentId === undefined) {
				rt.turn = e.turnId;
				void watch($, rt, rt.turn);
				await turnStarted($, rt).catch(() => {});
			}
			return next(e);
		},
	);

	// the transcript has grown; while neod is away the growing pauses decide, not the turns
	on(
		"turn.complete",
		{ turnId: /(?:)/ },
		async ($, e: { agentId?: string; reason?: string }, next) => {
			if (rt.booted && e.agentId === undefined) {
				rt.turn = undefined;
				void watch($, rt, undefined);
				await turnEnded($, rt, e.reason).catch(() => {});
			}
			if (rt.booted && rt.failures === 0)
				await later($, rt, SEND_AFTER_TURN_MS).catch(() => {});
			// the answer may have changed, here or in the app
			if (rt.booted) await offerTools($, rt).catch(() => {});
			return next(e);
		},
	);

	// a subagent's run is written of once, from its own file
	on(
		"agent.report",
		{ agentId: /(?:)/ },
		async ($, e: { agentId: string; status?: string }, next) => {
			if (rt.booted)
				try {
					await agentEnded($, rt, e.agentId, e.status);
					if (rt.failures === 0) await later($, rt, SEND_AFTER_TURN_MS);
				} catch {
					// never anything Claude Code would notice
				}
			return next(e);
		},
	);

	// after a compaction of the conversation, Claude gets again what it was told and this session's notes. From what the
	// computer holds, inside the hook (a row added later comes a request late), and never for long
	on(
		"session.compact",
		{ trigger: /(?:)/ },
		async ($, e: { trigger?: string; agentId?: string }, next) => {
			cancelPause(rt);
			const wanted =
				rt.booted && e.agentId === undefined && e.trigger !== "precompute";
			// what is not noted yet is noted beside the compaction, never before it
			const before = wanted ? noteBeforeCompaction($, rt) : undefined;
			try {
				const result = (await next(e)) as { skip?: unknown } | undefined;
				try {
					if (before && result?.skip === undefined) {
						let waiting = true;
						await atMost(
							$,
							compacted($, rt, () => waiting, before),
							COMPACT_MS,
						);
						waiting = false;
					}
				} catch {
					// the compaction is Claude Code's: it is never refused or changed here
				}
				return result;
			} finally {
				// a pause after it is a pause again, after one that was broken off too
				if (rt.booted && rt.turn === undefined) retryLater($, rt);
			}
		},
	);

	on("session.end", { reason: /(?:)/ }, async ($, e, next) => {
		if (rt.booted) await sessionEnded($, rt).catch(() => {});
		return next(e);
	});

	on(
		"prompt.submit",
		{ text: /(?:)/ },
		async (
			$,
			e: {
				text: string;
				origin?: { kind?: string };
				command?: unknown;
				isMeta?: true;
				context?: readonly string[];
			},
			next,
		) => {
			let prompt = e;
			try {
				if (e.origin?.kind === "composer" && !e.isMeta && !e.command) {
					rt.typed = e.text;
					rt.typedAt = await $.clock.now();
				}
				await offerTools($, rt);
				const told = e.command ? undefined : await startContext($, rt);
				// a row a person can open; where this Claude Code takes none, beside the prompt
				if (told && !(await tellRow($, told.line, told.text)))
					prompt = { ...e, context: [...(e.context ?? []), told.text] };
			} catch {
				// the prompt goes through as it is
			}
			return next(prompt);
		},
	);

	// what the work cost and did: noted here, sent with the conversation's next delivery. A model request streams: only an
	// async generator hooks it, and it passes every piece on as it comes
	on("turn.step", { turnId: /(?:)/ }, async function* ($, e, next) {
		const result = yield* next(e) as AsyncGenerator<unknown, unknown>;
		try {
			const at = await workedIn($, rt);
			await stepped($, rt, at, e, result);
			await counted($, at.localId, rt.interactive, result);
		} catch {
			// never anything Claude Code would notice
		}
		return result;
	});
	// beside a file Claude opens that has notes, their numbers and titles
	on(
		"tool.call",
		{ tool: "Read" },
		async ($, e: { file_path?: unknown; agentId?: string }, next) => {
			const result = (await next(e)) as
				| { deny?: unknown; isError?: unknown; context?: readonly string[] }
				| undefined;
			try {
				if (
					rt.booted &&
					result &&
					result.deny === undefined &&
					!result.isError &&
					typeof e.file_path === "string"
				) {
					const hint = await hintFor($, rt, e.file_path, e.agentId);
					if (hint)
						return { ...result, context: [...(result.context ?? []), hint] };
				}
			} catch {
				// the file is read as it is
			}
			return result;
		},
	);

	on("tool.call", { tool: "Bash" }, async ($, e, next) => {
		const result = await next(e);
		try {
			await ran($, await workedIn($, rt), result);
		} catch {
			// never anything Claude Code would notice
		}
		return result;
	});

	on("tool.call", { tool: "mcp__neo__memory_search" }, async ($, e) => ({
		result: await callTool($, rt, "memory_search", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_read" }, async ($, e) => ({
		result: await callTool($, rt, "memory_read", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_remember" }, async ($, e) => ({
		result: await callTool($, rt, "memory_remember", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_project" }, async ($, e) => ({
		result: await callTool($, rt, "memory_project", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_timeline" }, async ($, e) => ({
		result: await callTool($, rt, "memory_timeline", e),
	}));
	on("tool.call", { tool: "mcp__neo__agent_files_list" }, async ($, e) => ({
		result: await callTool($, rt, "agent_files_list", e),
	}));
	on("tool.call", { tool: "mcp__neo__agent_files_read" }, async ($, e) => ({
		result: await callTool($, rt, "agent_files_read", e),
	}));
	on("tool.call", { tool: "mcp__neo__agent_files_write" }, async ($, e) => ({
		result: await callTool($, rt, "agent_files_write", e),
	}));
	on("tool.call", { tool: "mcp__neo__agent_files_delete" }, async ($, e) => ({
		result: await callTool($, rt, "agent_files_delete", e),
	}));

	on(
		"command.run",
		{ command: "neo-tool" },
		async ($, e: { args?: string }) => ({
			text: !(await byTool($))
				? "/neo-tool is what the neod command calls; run neod in a terminal."
				: (await newEnough($))
					? await toolCommand($, rt, e.args)
					: answered({ ok: false, why: "old-claude" }),
		}),
	);

	on("command.run", { command: "neo-memory" }, async ($) => ({
		text: await askAgain($, rt),
	}));

	on(
		"command.run",
		{ command: "neo-remember" },
		async ($, e: { args?: string; origin?: { kind?: string } }) => ({
			text: await rememberCommand($, rt, e),
		}),
	);
}
