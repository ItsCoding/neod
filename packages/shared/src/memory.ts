import { z } from "zod";

// Memory: sessions of Claude Code kept on neod. What the computers, the server and the web app agree on: the answers, the rows,
// the device protocol (v1) and the views of the Memory app. Every object is strict (an unknown field is refused) and every text
// and list has a maximum. All times are ms since the epoch, all sizes bytes. Text from conversations is plain data, never HTML.

/** The most rows of one delivery. */
export const MEMORY_ROWS_MAX = 500;
/** The most characters of a row's `text`, and of its `output`. A longer one is cut on the computer (`cut`). */
export const MEMORY_TEXT_MAX = 64_000;
/** The most characters of a folder's, repository's or computer's name. */
export const MEMORY_NAME_MAX = 120;
/** The most characters of a session's title. */
export const MEMORY_TITLE_MAX = 200;
/** The most characters of a row's `file`. */
export const MEMORY_FILE_MAX = 4096;
/** The most characters of a folder as the app shows it. */
export const MEMORY_FOLDER_MAX = 300;
/** The most rows a computer reports as still waiting. */
export const MEMORY_WAITING_MAX = 1_000_000;
/** The most folders of one hello. */
export const MEMORY_FOLDERS_MAX = 500;
/** The most characters of a repository's remote. */
export const MEMORY_REMOTE_MAX = 2048;
/** The largest request body of a device route. A computer closes a delivery before it (500 rows may not all fit). */
export const MEMORY_BODY_MAX = 2 * 1024 * 1024;
/** The most entries of a list in the app (projects, computers). */
export const MEMORY_LIST_MAX = 1000;
/** The most sessions a project's page lists (the newest). */
export const MEMORY_LATEST_MAX = 50;
/** The most conversations of one page of search results, and the most further passages of one. */
export const MEMORY_RESULTS_MAX = 50;

/** An id of a project, computer or session: nothing that could be a path. */
export const MemoryId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
/** The random id a computer made for one of its folders. */
export const MemoryLocalId = z.uuid();
const At = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();

/** What the owner said for a project on a computer. `facts` stores the answer and, in this milestone, sends nothing. */
export const MemoryAnswer = z.enum(["yes", "facts", "no", "later"]);
export type MemoryAnswer = z.infer<typeof MemoryAnswer>;

// Controls, format and other unprintable characters, line separators, every space but the plain one, and the characters that
// draw nothing.
const UNSEEN =
	/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;

/**
 * The name of a folder or repository (or of a computer). Before a Yes it is all a computer sends besides the random id, so it
 * can never be a path: no `/` or `\`, not `.`, `..` or `~`, no control or invisible character.
 */
export const MemoryName = z
	.string()
	.max(MEMORY_NAME_MAX)
	.refine(
		(name) =>
			name.trim() !== "" &&
			!["..", ".", "~"].includes(name) &&
			!/[/\\]/.test(name) &&
			!UNSEEN.test(name),
		"Not a plain name",
	);

// A home folder spelled out, which would name the person: Linux, macOS, root and Windows.
const HOME_PREFIX =
	/^(?:\/home\/|\/Users\/|\/root|[A-Za-z]:[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/])/;

/**
 * A folder as the app shows it, such as `~/code/neod`: the computer puts `~` for the home folder before sending, and a value that
 * still starts with one is refused. No control or invisible character. Sent only with a Yes or "Only facts".
 */
export const MemoryFolder = z
	.string()
	.min(1)
	.max(MEMORY_FOLDER_MAX)
	.refine(
		(folder) =>
			!UNSEEN.test(folder) &&
			!HOME_PREFIX.test(folder.trimStart().replace(/\/{2,}/g, "/")),
		"Not a folder with the home folder written as ~",
	);

/** A session's title: one line. */
export const MemoryTitle = z
	.string()
	.max(MEMORY_TITLE_MAX)
	.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u);

// ---------------------------------------------------------------------------------------------------------------- repositories

const SCHEMES = new Set(["https", "http", "ssh", "git", "git+ssh", "ssh+git"]);
const HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])$/;

/**
 * One key for one repository, whatever form its remote has (https, ssh, `user@host:path`): `host[:port]/path`, without user,
 * password, port 22 or 443, `.git`, query, fragment or trailing slash. The host is lower case, the path as written. A local
 * path, `file:` and anything else gives null. `https://<key>` gives the same key again.
 */
export function repositoryKey(remote: string): string | null {
	const text = remote.trim();
	if (text === "" || text.length > MEMORY_REMOTE_MAX) return null;
	if (/[\s\p{C}\\]/u.test(text) || /^file:/i.test(text)) return null;
	let authority: string;
	let path: string;
	const url = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(text);
	if (url) {
		if (!SCHEMES.has((url[1] as string).toLowerCase())) return null;
		authority = (url[2] as string).replace(/^.*@/, "");
		path = url[3] as string;
	} else {
		if (text.includes("://")) return null;
		// The scp form: the colon comes before any slash. A single letter before it is a Windows drive.
		const scp = /^(?:[^@/:]+@)?(\[[^\]/]*\]|[^/:@[\]]{2,}):([^?#]*)/.exec(text);
		if (!scp) return null;
		authority = scp[1] as string;
		path = scp[2] as string;
		// `user:password@host:path`, which git does not know: the password must not end up in the key.
		if (/^[^/]*@/.test(path)) return null;
	}
	const parts = /^(\[[^\]]*\]|[^:[\]]*)(?::(\d{1,5}))?$/.exec(authority);
	if (!parts) return null;
	const host = (parts[1] as string).toLowerCase().replace(/\.$/, "");
	if (!HOST.test(host)) return null;
	const port =
		parts[2] === undefined || parts[2] === "22" || parts[2] === "443"
			? ""
			: `:${parts[2]}`;
	const segments = path.split("/").filter((segment) => segment !== "");
	const last = segments.pop();
	if (last === undefined) return null;
	const name = last.replace(/\.git$/i, "");
	if (name !== "") segments.push(name);
	if (segments.length === 0) return null;
	if (segments.some((segment) => segment === "." || segment === ".."))
		return null;
	return `${host}${port}/${segments.join("/")}`;
}

/** Whether a remote names a user or password before its host. */
const hasSignIn = (remote: string) =>
	remote.includes("://")
		? /:\/\/[^/?#]*@/.test(remote)
		: /^[^/:]*@/.test(remote);

/** A remote as a computer may send it: a repository on a server, without user, password, query or fragment. */
export const MemoryRepository = z
	.string()
	.max(MEMORY_REMOTE_MAX)
	.refine(
		(remote) =>
			!hasSignIn(remote) &&
			!/[?#]/.test(remote) &&
			repositoryKey(remote) !== null,
		"Not a repository address without a sign-in",
	);

// ------------------------------------------------------------------------------------------------------------------------ rows

/** What a row is. Files only read give `read`: the name, never the content. */
export const MemoryKind = z.enum([
	"message",
	"answer",
	"command",
	"change",
	"read",
]);
export type MemoryKind = z.infer<typeof MemoryKind>;

const rowShape = {
	/** The row's id in the transcript: a delivery sent twice is found by it. */
	uuid: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
	at: At,
	kind: MemoryKind,
	/** The message or answer, the command, the change; empty only for a `read`. */
	text: z.string().max(MEMORY_TEXT_MAX),
	/** What a command printed. */
	output: z.string().max(MEMORY_TEXT_MAX).optional(),
	/**
	 * A command whose printed text is not kept: it names a secret file, or may reach a place outside the project. Nothing
	 * about what that text was, and not which of the two.
	 */
	outputLeftOut: z.literal(true).optional(),
	/** The file changed or read. */
	file: z.string().min(1).max(MEMORY_FILE_MAX).optional(),
	/** The computer left out part of a too long text. */
	cut: z.literal(true).optional(),
	/** Which of several agents of the session wrote it; absent for the main one. */
	lane: z.string().min(1).max(100).optional(),
	/**
	 * A message the computer knows a person typed, from how the transcript records it. Absent: nobody can tell (`claude -p`, an
	 * SDK program, an older plugin), and nothing of it counts as the owner's word.
	 */
	typed: z.literal(true).optional(),
};

const checkRow = (
	row: {
		kind: MemoryKind;
		text: string;
		output?: string;
		outputLeftOut?: true;
	},
	ctx: z.RefinementCtx,
) => {
	if (row.kind !== "read" && row.text === "")
		ctx.addIssue({
			code: "custom",
			path: ["text"],
			message: "Empty text",
		});
	if (row.kind === "read" && row.output !== undefined)
		ctx.addIssue({
			code: "custom",
			path: ["output"],
			message: "A read has no output",
		});
	if (row.kind !== "command" && row.outputLeftOut)
		ctx.addIssue({
			code: "custom",
			path: ["outputLeftOut"],
			message: "Only a command has output",
		});
};

/** One thing that happened in a session, as a computer sends it. */
export const MemoryRow = z.strictObject(rowShape).superRefine(checkRow);
export type MemoryRow = z.infer<typeof MemoryRow>;

// ------------------------------------------------------------------------------------------------------------------- addresses

// No leading zero, so one row has one address.
const ADDRESS = /^([A-Za-z0-9_-]{1,100})\/([1-9][0-9]{0,8})$/;

/**
 * The session and number of `<session id>/<number>`, or null. The session id is neod's (not Claude Code's). Numbers start at 1,
 * are given when a row arrives and are never used again.
 */
export function parseAddress(
	address: string,
): { session: string; number: number } | null {
	const match = ADDRESS.exec(address);
	if (!match) return null;
	return { session: match[1] as string, number: Number(match[2]) };
}

/** `<session id>/<number>`; throws for a session id or number `parseAddress` would not give back. */
export function formatAddress(session: string, number: number): string {
	const address = `${session}/${number}`;
	const parsed = parseAddress(address);
	if (parsed?.session !== session || parsed.number !== number)
		throw new Error("Not a memory address");
	return address;
}

export const MemoryAddress = z
	.string()
	.refine((address) => parseAddress(address) !== null, "Not a memory address");
export type MemoryAddress = z.infer<typeof MemoryAddress>;

// ------------------------------------------------------------------------------------------------------ device protocol, v1

/** A computer's system, as `process.platform` names it. */
export const MemoryPlatform = z.enum(["linux", "darwin", "win32"]);
export type MemoryPlatform = z.infer<typeof MemoryPlatform>;

/** The random id a computer's installation keeps (128 bits), so that neod knows it again; neod keeps its hash. */
export const MemoryInstallation = z.string().regex(/^[0-9a-f]{32}$/);

/** A computer trades the one-time code of the app's command for its own token. */
export const ConnectRequest = z.strictObject({
	v: z.literal(1),
	code: z.string().min(1).max(100),
	name: MemoryName,
	platform: MemoryPlatform,
	installation: MemoryInstallation.optional(),
});
export type ConnectRequest = z.infer<typeof ConnectRequest>;

export const ConnectReply = z.strictObject({
	device: MemoryId,
	/** The `memory-device` token, shown to this computer once. */
	token: z.string().min(1).max(200),
});
export type ConnectReply = z.infer<typeof ConnectReply>;

/** One project of the list ticked with the `neod` command. */
export const MemoryListItem = z.strictObject({
	name: MemoryName,
	/** The folder as the computer shows it, with "~" for the home folder. */
	label: z.string().max(400),
	answer: z.enum(["yes", "facts"]),
	/** Whether the conversations from before are to be sent too. */
	older: z.boolean(),
	/** Conversations and claude-mem notes found on the computer; null: not counted. */
	sessions: z.number().int().nonnegative().nullable(),
	notes: z.number().int().nonnegative().nullable(),
	/** Every folder of the row, where it has several. */
	folders: z.array(z.string().max(400)).max(50).optional(),
});
export type MemoryListItem = z.infer<typeof MemoryListItem>;

export const MEMORY_LIST_ITEMS_MAX = 500;

/** Whether claude-mem's notes of a row are imported: with a Yes and the older conversations. Uncounted (null) may be some. */
export const itemHasNotes = (item: MemoryListItem): boolean =>
	item.answer === "yes" && item.older && item.notes !== 0;

/** Whether confirming asks for the password: it starts the import of claude-mem's notes. */
export const listHasNotes = (items: readonly MemoryListItem[]): boolean =>
	items.some(itemHasNotes);

export const MEMORY_LIST_TAKEN_MAX = 25_000;

/**
 * A computer hands in the list it ticked, asks what became of it, or says of a confirmed one which of its folders with
 * announced notes it took over. No conversation and no note of a list is sent before it is confirmed.
 */
export const ListRequest = z.union([
	z.strictObject({
		v: z.literal(1),
		items: z.array(MemoryListItem).min(1).max(MEMORY_LIST_ITEMS_MAX),
	}),
	z.strictObject({
		v: z.literal(1),
		id: MemoryId,
		took: z.array(MemoryId).min(1).max(MEMORY_LIST_TAKEN_MAX).optional(),
	}),
]);
export type ListRequest = z.infer<typeof ListRequest>;

/** A computer gives its own access back, before the `neod` command takes the plugin away. */
export const LeaveRequest = z.strictObject({ v: z.literal(1) });

export const MemoryListState = z.enum([
	"waiting",
	"confirmed",
	"refused",
	/** Unknown here, or a later list of the computer took its place. */
	"gone",
]);
export type MemoryListState = z.infer<typeof MemoryListState>;

/** A list that waits for the owner's click in neod. */
export const MemoryList = z.strictObject({
	id: MemoryId,
	computer: z.string(),
	createdAt: z.number(),
	/** It took the place of a list that still waited. */
	replaced: z.boolean(),
	items: z.array(MemoryListItem),
});
export type MemoryList = z.infer<typeof MemoryList>;

/**
 * The folders a computer asks about: a random id and a name each, nothing else. `tooLarge`: it could not look through all of the
 * folder for files of secrets, so it sends no output of its commands. `waits`: rows are held on the computer, because the folder
 * they were written in is gone, empty or perhaps another one now, or a file that has to be read there cannot be.
 */
export const HelloRequest = z.strictObject({
	v: z.literal(1),
	installation: MemoryInstallation.optional(),
	folders: z
		.array(
			z.strictObject({
				localId: MemoryLocalId,
				name: MemoryName,
				tooLarge: z.literal(true).optional(),
				waits: z.literal(true).optional(),
			}),
		)
		.max(MEMORY_FOLDERS_MAX),
	/**
	 * A No or "Only facts" the computer remembers, said again so that it holds after neod was restored or the computer was
	 * connected anew: folders by their random id alone. `age`: how long ago the computer learned it, in milliseconds.
	 */
	holds: z
		.array(
			z.strictObject({
				localId: MemoryLocalId,
				answer: z.enum(["no", "facts"]),
				revision: Count,
				age: Count,
			}),
		)
		.max(MEMORY_FOLDERS_MAX)
		.optional(),
});
export type HelloRequest = z.infer<typeof HelloRequest>;

/**
 * What holds this connection back although it says Yes or "Only facts". `no`, `facts`: the same computer said that over
 * another connection, at `at`, and it holds until the owner counts the newer answer. `blocked`: a project of the same
 * computer is under "No on all computers", until that is lifted. It is no answer of this connection: the computer never
 * takes it for something the person said here.
 */
export const MemoryHeldBack = z.strictObject({
	answer: z.enum(["no", "facts", "blocked"]),
	at: At.optional(),
});
export type MemoryHeldBack = z.infer<typeof MemoryHeldBack>;

/**
 * Stop sending, with the answer that forbids it. With `heldBack` the answer is this connection's own and stands: what
 * forbids is the older one.
 */
export const MemoryStop = z.strictObject({
	stop: z.literal(true),
	answer: MemoryAnswer.nullable(),
	heldBack: MemoryHeldBack.optional(),
});

const HelloProject = z.strictObject({
	localId: MemoryLocalId,
	/** Null: not answered yet. */
	answer: MemoryAnswer.nullable(),
	/** Whether older sessions of the folder are wanted; null: not answered yet. */
	older: z.boolean().nullable(),
	/** Rises with every change of the answer, so the computer notices one made in the app. */
	revision: Count,
	/** "Only facts", and neod can draw now: send. Absent: keep what there is to send. */
	take: z.literal(true).optional(),
	/** neod's clock when it said this, to read `yesAt` by. */
	now: At,
	/**
	 * With a Yes: when the Yes in force began, on neod's clock. Another value than before means the Yes was interrupted, also
	 * where the answer reads the same: nothing written before it is sent.
	 */
	yesAt: At.optional(),
	heldBack: MemoryHeldBack.optional(),
	/** A No held here once: the question about older sessions says that they include what was written under it. */
	saidNo: z.literal(true).optional(),
});

export const HelloReply = z.strictObject({
	projects: z.array(HelloProject).max(MEMORY_FOLDERS_MAX),
	/** neod counts the tokens of folders answered No from this computer; absent: it does not. */
	countNo: z.boolean().optional(),
	/**
	 * This computer writes running notes, for its folders answered Yes, and sends them to `notes`; absent: it writes none.
	 */
	runningNotes: z.boolean().optional(),
	/** The owner asked this computer to import what claude-mem collected (`memory-claude-mem.ts`); absent: send nothing. */
	claudeMem: z
		.strictObject({
			/** The claude-mem projects without a folder that neod takes besides the folders answered Yes. */
			names: z.array(MemoryName).max(MEMORY_FOLDERS_MAX),
			/** Folders answered Yes that are not to be imported. */
			skip: z.array(MemoryLocalId).max(MEMORY_FOLDERS_MAX).optional(),
			/** Another one for each time the owner starts the import: then the computer looks at everything again. */
			run: Count,
		})
		.optional(),
	/** The owner asked to see the names of this computer's claude-mem projects without a folder: it may tell them. */
	claudeMemNames: z.literal(true).optional(),
	/**
	 * With `runningNotes`: how many milliseconds ago notes were switched on for this computer. Nothing written before that
	 * moment is noted or summarised.
	 */
	notesFor: z.number().int().nonnegative().optional(),
	/** With `runningNotes`: a note may say which earlier ones it takes the place of (`MemoryNoteInput.replaces`). */
	noteFields: z.literal(2).optional(),
	/** With `runningNotes`: a decision may carry the developer's own words (`MemoryNoteInput.quote` and `quoteRow`). */
	noteQuotes: z.literal(true).optional(),
	/**
	 * The computer's other folders that neod takes from: a folder answered No is not named again, so this is how it hears of
	 * an answer changed in neod.
	 */
	others: z.array(HelloProject).max(MEMORY_FOLDERS_MAX).optional(),
});
export type HelloReply = z.infer<typeof HelloReply>;

/** The owner's answer for one folder. A repository and the folder as shown may come only with `yes` or `facts`. */
export const AnswerRequest = z
	.strictObject({
		v: z.literal(1),
		localId: MemoryLocalId,
		name: MemoryName,
		answer: MemoryAnswer,
		older: z.boolean().optional(),
		repository: MemoryRepository.optional(),
		folder: MemoryFolder.optional(),
	})
	.superRefine((request, ctx) => {
		if (request.answer === "yes" || request.answer === "facts") return;
		for (const field of ["repository", "folder"] as const)
			if (request[field] !== undefined)
				ctx.addIssue({
					code: "custom",
					path: [field],
					message: "Not without a Yes",
				});
	});
export type AnswerRequest = z.infer<typeof AnswerRequest>;

/** The stored answer of the folder, as a hello would give it. */
export const AnswerReply = HelloProject;
export type AnswerReply = z.infer<typeof AnswerReply>;

/** Rows of one session of one folder. `session` is Claude Code's session id. */
export const RowsRequest = z.strictObject({
	v: z.literal(1),
	localId: MemoryLocalId,
	session: MemoryId,
	title: MemoryTitle.optional(),
	/** The `yesAt` the computer goes by; rows under another one are not taken. */
	yesAt: At.optional(),
	rows: z.array(MemoryRow).max(MEMORY_ROWS_MAX),
	/** No person types in this session. Once said of a session, it stays. */
	interactive: z.literal(false).optional(),
	/** How many rows of approved projects still wait on the computer after this request. */
	waiting: z.number().int().min(0).max(MEMORY_WAITING_MAX).optional(),
});
export type RowsRequest = z.infer<typeof RowsRequest>;

/** How many rows were stored and how many neod had already; or stop, with the answer that forbids sending. */
export const RowsReply = z.union([
	z.strictObject({ stored: Count, known: Count }),
	MemoryStop,
]);
export type RowsReply = z.infer<typeof RowsReply>;

/** The name in the secret store of the key a project's sessions are sealed with. */
export const memoryKeyName = (projectId: string) =>
	`memory/project/${projectId}`;

// ---------------------------------------------------------------------------------------------------------------------- search

/** A search of the app. Sent by POST: the text never stands in an address. */
export const MemorySearchRequest = z.strictObject({
	q: z.string().min(1).max(500),
	/** The same question in the other language; both are searched. */
	also: z.string().min(1).max(500).optional(),
	project: MemoryId.optional(),
	device: MemoryId.optional(),
	since: At.optional(),
	until: At.optional(),
	/** A kind of row, or only the facts, chats or running notes, which the app alone is given. */
	kind: z.union([MemoryKind, z.enum(["fact", "chat", "note"])]).optional(),
	/** The `cursor` of the answer before, for the next page. */
	cursor: z.string().min(1).max(200).optional(),
});
export type MemorySearchRequest = z.infer<typeof MemorySearchRequest>;

/** A found piece of a row: plain text, and the ranges of it to mark, as string indexes (end excluded). */
export const Passage = z
	.strictObject({
		address: MemoryAddress,
		kind: MemoryKind,
		text: z.string().max(MEMORY_TEXT_MAX),
		marks: z.array(z.tuple([Count, Count])).max(200),
	})
	.refine(
		({ text, marks }) =>
			marks.every(([start, end]) => start < end && end <= text.length),
		{ path: ["marks"], message: "A mark outside the text" },
	);
export type Passage = z.infer<typeof Passage>;

/** The matches of one conversation: the best one and the others. */
export const MemorySearchConversation = z.strictObject({
	session: MemoryId,
	title: MemoryTitle,
	project: MemoryId,
	device: MemoryId,
	/** When the session was last active. */
	at: At,
	best: Passage,
	more: z.array(Passage).max(MEMORY_RESULTS_MAX),
});
export type MemorySearchConversation = z.infer<typeof MemorySearchConversation>;

export const MemorySearchReply = z.strictObject({
	conversations: z.array(MemorySearchConversation).max(MEMORY_RESULTS_MAX),
	/** How many conversations match in all, on every page. */
	total: z.number().int().nonnegative().optional(),
	/** The index is being rebuilt: older passages may be missing. */
	rebuilding: z.boolean(),
	/** Searched by words only: the model is loading, or not there. Absent: by words and meaning. */
	meaning: z.enum(["loading", "off"]).optional(),
	/** Present when there is a next page. */
	cursor: z.string().min(1).max(200).optional(),
});
export type MemorySearchReply = z.infer<typeof MemorySearchReply>;

// ------------------------------------------------------------------------------------------------------------------- the app

/** A stored row with its number (the second half of its address). */
export const MemoryViewRow = z
	.strictObject({ ...rowShape, number: z.number().int().positive() })
	.superRefine(checkRow);
export type MemoryViewRow = z.infer<typeof MemoryViewRow>;

/** A part of one conversation. */
export const MemoryConversation = z.strictObject({
	session: MemoryId,
	title: MemoryTitle,
	project: MemoryId,
	device: MemoryId,
	startedAt: At,
	lastAt: At,
	rows: z.array(MemoryViewRow).max(MEMORY_ROWS_MAX),
	/** The number to read on from; null at the end. */
	next: z.number().int().positive().nullable(),
});
export type MemoryConversation = z.infer<typeof MemoryConversation>;

/** One computer's part of a project. */
export const MemoryProjectComputer = z.strictObject({
	device: MemoryId,
	/** Null: asked, not answered. */
	answer: MemoryAnswer.nullable(),
	older: z.boolean().nullable(),
	/** The folder as the computer named it with its Yes; null: not sent. */
	folder: MemoryFolder.nullable(),
	sessions: Count,
	bytes: Count,
	/** It stopped sending, and the owner has not yet said whether to keep or delete what is stored. */
	keepPending: z.boolean(),
	/** It says Yes or "Only facts" and nothing of that is taken: `computers.countNow` counts it. */
	heldBack: MemoryHeldBack.optional(),
});
export type MemoryProjectComputer = z.infer<typeof MemoryProjectComputer>;

const projectShape = {
	id: MemoryId,
	name: MemoryName,
	/** `repositoryKey` of the remote; null: not a repository, or not known. */
	repository: z.string().max(MEMORY_REMOTE_MAX).nullable(),
	/** No on all computers. */
	blocked: z.boolean(),
	/** Another project of the same repository: the two hold content of their own and are not merged. Null: none. */
	sameRepositoryAs: MemoryId.nullable(),
	computers: z.array(MemoryProjectComputer).max(MEMORY_LIST_MAX),
	sessions: Count,
	bytes: Count,
	/** The last delivery; null: nothing stored. */
	lastAt: At.nullable(),
};

/** A project in the list. */
export const MemoryProjectSummary = z.strictObject(projectShape);
export type MemoryProjectSummary = z.infer<typeof MemoryProjectSummary>;

export const MemorySessionSummary = z.strictObject({
	id: MemoryId,
	title: MemoryTitle,
	device: MemoryId,
	startedAt: At,
	lastAt: At,
	rows: Count,
	bytes: Count,
});
export type MemorySessionSummary = z.infer<typeof MemorySessionSummary>;

/** A project's page: the summary and its newest sessions. */
export const MemoryProjectDetail = z.strictObject({
	...projectShape,
	latest: z.array(MemorySessionSummary).max(MEMORY_LATEST_MAX),
});
export type MemoryProjectDetail = z.infer<typeof MemoryProjectDetail>;

/** A computer with access. */
export const MemoryComputer = z.strictObject({
	id: MemoryId,
	name: MemoryName,
	platform: MemoryPlatform,
	createdAt: At,
	lastSeenAt: At.nullable(),
	/** Rows still waiting there, as its last delivery said; null: it has not said. */
	waiting: Count.max(MEMORY_WAITING_MAX).nullable(),
	/** The projects it has a Yes for. */
	sends: z.array(MemoryId).max(MEMORY_LIST_MAX),
	/** Further projects the owner let it search and read. */
	granted: z.array(MemoryId).max(MEMORY_LIST_MAX),
	/** Set when its access was removed; it is listed while something it sent is stored. */
	removedAt: At.nullable(),
	/** The projects it is held back in, by what it said over another connection. */
	heldBack: z
		.array(z.strictObject({ project: MemoryId, ...MemoryHeldBack.shape }))
		.max(MEMORY_LIST_MAX)
		.optional(),
	/** What is stored of what it sent. */
	sessions: Count,
	bytes: Count,
});
export type MemoryComputer = z.infer<typeof MemoryComputer>;

/** "Add a computer": the one command to run there, good once until `expiresAt`. */
export const MemoryInvite = z.strictObject({
	command: z.string().min(1).max(2000),
	expiresAt: At,
	/** For a computer connected before: puts only the `neod` command there. Missing where this neod has none. */
	cliCommand: z.string().max(2000).optional(),
});
export type MemoryInvite = z.infer<typeof MemoryInvite>;

/** How many months conversations are kept; null: no limit. */
export const MemoryKeepMonths = z
	.union([z.literal(3), z.literal(6), z.literal(12), z.literal(24)])
	.nullable();
export type MemoryKeepMonths = z.infer<typeof MemoryKeepMonths>;

/**
 * Whether neod takes what computers send, and why not. `list-missing` and `list-damaged`: the list of what was decided
 * (kept beside the database, not in a backup) cannot be trusted, and the owner confirms once. `disk-full`, `nas-away` and
 * `restoring` (after a restore of neod, until what is missing is back) go on by themselves: when there is room, when the
 * share answers, when the files are through. `put-back`: after a restore, until the owner has answered.
 */
export const MemoryReceiving = z.strictObject({
	open: z.boolean(),
	reason: z
		.enum([
			"list-missing",
			"list-damaged",
			"disk-full",
			"nas-away",
			"restoring",
			"put-back",
		])
		.nullable(),
	/** After a restore without the list of deletions: put back the conversations of the backup? Asked once. */
	askPutBack: z.literal(true).optional(),
	/** After a restore: the keep time that came back. Nothing goes by age until the owner confirms it. */
	confirmKeep: z
		.strictObject({
			keepMonths: MemoryKeepMonths,
			/** Listed conversations whose content the restore could not bring back. */
			lost: z.number().int().positive().optional(),
		})
		.optional(),
});
export type MemoryReceiving = z.infer<typeof MemoryReceiving>;

/** Where the stored conversations are. */
export const MemoryLocation = z.enum(["disk", "nas"]);
export type MemoryLocation = z.infer<typeof MemoryLocation>;

export const MemorySettings = z.strictObject({
	keepMonths: MemoryKeepMonths.default(12),
	location: MemoryLocation.default("disk"),
});
export type MemorySettings = z.infer<typeof MemorySettings>;

const Percent = z.number().min(0).max(100);

/** "Storage and settings". */
/** How the search index is doing. */
export const MemoryIndexStatus = z.strictObject({
	model: z.strictObject({
		state: z.enum(["missing", "downloading", "ready", "failed"]),
		doneBytes: Count,
		totalBytes: Count,
		/** Why it failed. */
		reason: z.enum(["network", "checksum", "disk-full"]).optional(),
	}),
	/** Stored rows that are not findable by words yet. */
	rowsLeft: Count,
	/** Pieces that wait for their vector, of those that get one. */
	meaningLeft: Count,
	meaningTotal: Count,
	/** Null: nothing to estimate it from. */
	secondsLeft: Count.nullable(),
	paused: z.enum(["disk-full", "hardware-check", "unavailable"]).nullable(),
	/** Conversations left out after they failed, until neod starts again. */
	setAside: Count,
});
export type MemoryIndexStatus = z.infer<typeof MemoryIndexStatus>;

export const MemoryStorage = z.strictObject({
	sessions: Count,
	/** Projects with something stored. */
	projects: Count,
	/** The stored conversations, compressed. */
	bytes: Count,
	/** The search index. */
	indexBytes: Count,
	/** Free on neod's own disk; null: unknown. */
	freeBytes: Count.nullable(),
	/** `share <name>, folder <path>` in words when a NAS is set up; null: there is none. */
	nasFolder: z.string().max(500).nullable(),
	settings: MemorySettings,
	/**
	 * A move in progress. `running` false: it did not finish (the share was away); it goes on at the next start, or when it
	 * is asked for again, and Stop calls it off.
	 */
	move: z
		.strictObject({
			to: MemoryLocation,
			doneBytes: Count,
			totalBytes: Count,
			running: z.boolean(),
		})
		.nullable(),
	/** Files the last move left on the old place because neod does not know them; absent: none. Numbers only. */
	left: z.strictObject({ files: Count, bytes: Count }).optional(),
	rebuildPercent: Percent.nullable(),
	index: MemoryIndexStatus,
	/** How far the export that is being downloaded is; null: none. */
	exportPercent: Percent.nullable(),
	/** Projects a computer said are too large to be looked through for files of secrets; absent: none. */
	tooLarge: z
		.array(z.strictObject({ project: MemoryName, computer: MemoryName }))
		.optional(),
	/** Projects of which something is held on a computer; absent: none. */
	waits: z
		.array(z.strictObject({ project: MemoryName, computer: MemoryName }))
		.optional(),
});
export type MemoryStorage = z.infer<typeof MemoryStorage>;

/** A project in one of the overview's lists, with the computers it is about. */
export const MemoryProjectComputers = z.strictObject({
	project: MemoryId,
	name: MemoryName,
	devices: z.array(MemoryId).min(1).max(MEMORY_LIST_MAX),
});
export type MemoryProjectComputers = z.infer<typeof MemoryProjectComputers>;

/** What the app's frame and its empty search page show. */
export const MemoryOverview = z.strictObject({
	sessions: Count,
	/** Projects with something stored. */
	projects: Count,
	/** Computers with access. */
	computers: Count,
	bytes: Count,
	/** When the oldest stored conversation started; null: nothing stored. */
	oldestAt: At.nullable(),
	/** Projects a computer asked about and the owner has not answered. */
	waiting: z.array(MemoryProjectComputers).max(MEMORY_LIST_MAX),
	/** "Keep or delete what is stored?" is open for these. */
	keepOrDelete: z.array(MemoryProjectComputers).max(MEMORY_LIST_MAX),
});
export type MemoryOverview = z.infer<typeof MemoryOverview>;

/** Sessions of a project, newest first. */
export const MemorySessionPage = z.strictObject({
	sessions: z.array(MemorySessionSummary).max(MEMORY_LATEST_MAX),
	/** The `cursor` of the next page; null at the end. */
	next: z.string().max(200).nullable(),
});
export type MemorySessionPage = z.infer<typeof MemorySessionPage>;

/** Where the finished export is downloaded: once, within a minute, by the session that asked. */
export const MemoryExportLink = z.strictObject({ url: z.string().max(500) });
export type MemoryExportLink = z.infer<typeof MemoryExportLink>;

/**
 * What happens to the owner's own words on the pages of a project whose data goes as a whole. Absent: their text on the
 * project's page is kept as a note of theirs, and what they took over with "Edit" stays.
 */
export const MemoryPageChoice = z.strictObject({
	keepMine: z.boolean().optional(),
	takenToo: z.boolean().optional(),
});
export type MemoryPageChoice = z.infer<typeof MemoryPageChoice>;

/** What "Delete conversations" (or a project's page) deletes. */
export const MemoryDelete = z.discriminatedUnion("by", [
	z.strictObject({
		by: z.literal("project"),
		project: MemoryId,
		/** Only what these computers sent; absent: all of the project. */
		devices: z.array(MemoryId).min(1).max(MEMORY_LIST_MAX).optional(),
		...MemoryPageChoice.shape,
	}),
	z.strictObject({ by: z.literal("device"), device: MemoryId }),
	z.strictObject({
		by: z.literal("age"),
		months: z.union([z.literal(1), z.literal(3), z.literal(6)]),
	}),
	z.strictObject({
		by: z.literal("everything"),
		...MemoryPageChoice.shape,
	}),
]);
export type MemoryDelete = z.infer<typeof MemoryDelete>;

/** How much a `MemoryDelete` would delete, for the question before it. */
export const MemoryDeleteSize = z.strictObject({
	sessions: Count,
	bytes: Count,
	facts: Count,
	/** Running and imported notes and summaries. */
	notes: Count,
	summaries: Count,
	/** Where pages go: neod's paragraphs, the pages with any, those with the owner's words, and the paragraphs they took over. */
	paragraphs: Count.optional(),
	pages: Count.optional(),
	mine: Count.optional(),
	taken: Count.optional(),
});
export type MemoryDeleteSize = z.infer<typeof MemoryDeleteSize>;

// ------------------------------------------------------------------------------- "the same computer as …", before the click

/** The connections neod knows, and those the owner named the same computer. */
export const MemoryComputerLinks = z.strictObject({
	computers: z.array(
		z.strictObject({
			id: MemoryId,
			name: MemoryName,
			createdAt: At,
			removedAt: At.nullable(),
		}),
	),
	same: z.array(z.strictObject({ device: MemoryId, as: MemoryId })),
});
export type MemoryComputerLinks = z.infer<typeof MemoryComputerLinks>;

export const MemoryComputerChange = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("same"),
		device: MemoryId,
		as: MemoryId,
	}),
	z.strictObject({
		type: z.literal("notSame"),
		device: MemoryId,
		as: MemoryId,
	}),
	z.strictObject({
		type: z.literal("countNow"),
		device: MemoryId,
		project: MemoryId,
	}),
]);
export type MemoryComputerChange = z.infer<typeof MemoryComputerChange>;

/** How much of what was sent is given: all of it, only its facts, or nothing. */
const Given = z.enum(["all", "facts", "nothing"]);

/** What a change would do to what `device` sent into `project`. */
export const MemoryComputerEffect = z.strictObject({
	project: MemoryId,
	device: MemoryId,
	from: Given,
	to: Given,
});
export type MemoryComputerEffect = z.infer<typeof MemoryComputerEffect>;
