import { describe, expect, test } from "vitest";
import { PRESET } from "./access.js";
import { ApiTokenKind, CreateTokenInput } from "./api-tokens.js";
import { FeatureId } from "./features.js";
import {
	AnswerReply,
	AnswerRequest,
	ConnectReply,
	ConnectRequest,
	formatAddress,
	HelloReply,
	HelloRequest,
	MEMORY_BODY_MAX,
	MemoryAnswer,
	MemoryComputer,
	MemoryConversation,
	MemoryDelete,
	MemoryIndexStatus,
	MemoryKind,
	MemoryName,
	MemoryProjectDetail,
	MemoryReceiving,
	MemoryRow,
	MemorySearchReply,
	MemorySearchRequest,
	MemorySettings,
	MemoryStorage,
	MemoryViewRow,
	memoryKeyName,
	Passage,
	parseAddress,
	RowsReply,
	RowsRequest,
	repositoryKey,
} from "./index.js";

const LOCAL = "3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23";
const row = { uuid: "a1", at: 1, kind: "message", text: "hello" } as const;
const ok = (
	schema: { safeParse(v: unknown): { success: boolean } },
	v: unknown,
) => schema.safeParse(v).success;

describe("answers and kinds", () => {
	test("are the fixed words", () => {
		expect(MemoryAnswer.options).toEqual(["yes", "facts", "no", "later"]);
		expect(MemoryKind.options).toEqual([
			"message",
			"answer",
			"command",
			"change",
			"read",
		]);
	});
});

describe("MemoryRow", () => {
	test("takes a plain row and every optional part", () => {
		expect(ok(MemoryRow, row)).toBe(true);
		expect(
			ok(MemoryRow, {
				...row,
				kind: "command",
				output: "x",
				file: "src/a.ts",
				cut: true,
				lane: "agent-1",
			}),
		).toBe(true);
	});

	test("refuses unknown fields, other kinds and cut: false", () => {
		expect(ok(MemoryRow, { ...row, thinking: "no" })).toBe(false);
		expect(ok(MemoryRow, { ...row, kind: "thinking" })).toBe(false);
		expect(ok(MemoryRow, { ...row, cut: false })).toBe(false);
		expect(ok(MemoryRow, { ...row, at: -1 })).toBe(false);
		expect(ok(MemoryRow, { ...row, at: 1.5 })).toBe(false);
		expect(ok(MemoryRow, { ...row, uuid: "" })).toBe(false);
	});

	test("allows an empty text only for a read", () => {
		for (const kind of ["message", "answer", "command", "change"])
			expect(ok(MemoryRow, { ...row, kind, text: "" }), kind).toBe(false);
		expect(
			ok(MemoryRow, { ...row, kind: "read", text: "", file: "src/a.ts" }),
		).toBe(true);
	});

	test("only a command can say that its output was left out", () => {
		const left = { ...row, kind: "command", outputLeftOut: true };
		expect(ok(MemoryRow, left)).toBe(true);
		expect(ok(MemoryViewRow, { ...left, number: 1 })).toBe(true);
		expect(ok(MemoryRow, { ...left, outputLeftOut: false })).toBe(false);
		for (const kind of ["message", "answer", "change", "read"])
			expect(ok(MemoryRow, { ...left, kind }), kind).toBe(false);
	});

	test("a read carries no output", () => {
		expect(ok(MemoryRow, { ...row, kind: "read", output: "content" })).toBe(
			false,
		);
	});

	test("bounds every text", () => {
		const long = "x".repeat(64_000);
		expect(ok(MemoryRow, { ...row, text: long, output: long })).toBe(true);
		expect(ok(MemoryRow, { ...row, text: `${long}x` })).toBe(false);
		expect(ok(MemoryRow, { ...row, output: `${long}x` })).toBe(false);
		expect(ok(MemoryRow, { ...row, file: "a".repeat(4097) })).toBe(false);
		expect(ok(MemoryRow, { ...row, lane: "a".repeat(101) })).toBe(false);
		expect(ok(MemoryRow, { ...row, uuid: "a".repeat(101) })).toBe(false);
	});

	test("a batch of the two longest rows fits the body limit, escaped at its worst", () => {
		const worst = "\u0001".repeat(64_000);
		const body = JSON.stringify([
			{ ...row, text: worst, output: worst },
			{ ...row, text: worst, output: worst },
		]);
		expect(body.length).toBeLessThan(MEMORY_BODY_MAX);
	});
});

describe("addresses", () => {
	test("format and parse", () => {
		expect(formatAddress("abc-1", 7)).toBe("abc-1/7");
		expect(parseAddress("abc-1/7")).toEqual({ session: "abc-1", number: 7 });
	});

	test.each([
		"",
		"abc",
		"abc/",
		"/1",
		"abc/0",
		"abc/01",
		"abc/-1",
		"abc/1.5",
		"a/b/1",
		"../1",
		"abc/1 ",
		"abc/9999999999999999999",
	])("refuses %j", (text) => {
		expect(parseAddress(text)).toBeNull();
	});

	test("does not make an address from a bad session or number", () => {
		expect(() => formatAddress("a/b", 1)).toThrow();
		expect(() => formatAddress("abc", 0)).toThrow();
		expect(() => formatAddress("abc", 1.5)).toThrow();
	});
});

describe("MemoryName", () => {
	test.each([
		"neod",
		"recipe-site",
		"My Projects (old)",
		"Büro",
		"a".repeat(120),
	])("takes %j", (name) => {
		expect(ok(MemoryName, name)).toBe(true);
	});

	test.each([
		"",
		"   ",
		".",
		"..",
		"~",
		"a/b",
		"/home/user",
		"a\\b",
		"C:\\code",
		"a\nb",
		"a\tb",
		"a\u0000b",
		"a\u007fb",
		"a\u200bb",
		"a\u202eb",
		"a\u2028b",
		"a\u00a0b",
		"a\u3164b",
		"a\u2800b",
		"a\ufe0fb",
		"a".repeat(121),
	])("refuses %j", (name) => {
		expect(ok(MemoryName, name)).toBe(false);
	});
});

describe("repositoryKey", () => {
	const key = "git.example.com/user/neod";
	test.each([
		"https://git.example.com/user/neod",
		"https://git.example.com/user/neod.git",
		"https://git.example.com/user/neod/",
		"https://git.example.com/user/neod.git/",
		"https://git.example.com:443/user/neod.git",
		"https://someone:secret@git.example.com/user/neod.git",
		"https://GIT.Example.com/user/neod",
		"http://git.example.com/user/neod",
		"ssh://git@git.example.com/user/neod.git",
		"ssh://git@git.example.com:22/user/neod",
		"git@git.example.com:user/neod.git",
		"git@git.example.com:/user/neod",
		"git.example.com:user/neod",
		"git://git.example.com/user/neod.git",
		"  https://git.example.com/user/neod  ",
	])("%j is the same repository", (remote) => {
		expect(repositoryKey(remote)).toBe(key);
	});

	test("keeps another port and the case of the path", () => {
		expect(repositoryKey("ssh://git@git.example.com:2222/User/Neod")).toBe(
			"git.example.com:2222/User/Neod",
		);
		expect(repositoryKey("ssh://git@[2001:db8::1]:22/user/neod")).toBe(
			"[2001:db8::1]/user/neod",
		);
	});

	test("a key sent back as an https address gives itself", () => {
		for (const remote of [
			"git@git.example.com:user/neod.git",
			"ssh://git@git.example.com:2222/user/neod",
		]) {
			const made = repositoryKey(remote) as string;
			expect(repositoryKey(`https://${made}`)).toBe(made);
		}
	});

	test.each([
		"",
		"   ",
		"/home/user/code/neod",
		"./neod",
		"../neod.git",
		"code/neod",
		"neod",
		"~/code/neod",
		"file:///srv/git/neod.git",
		"file:neod",
		"FILE:///srv/git/neod.git",
		"C:\\code\\neod",
		"C:/code/neod",
		"ftp://git.example.com/user/neod",
		"https://git.example.com",
		"https://git.example.com/",
		"https:///user/neod",
		"https://git.example.com/user/../neod",
		"https://git.example.com/user/neod with space",
		"git@:user/neod",
		"user:password@git.example.com:user/neod",
		`https://git.example.com/${"a".repeat(2048)}`,
	])("%j gives null", (remote) => {
		expect(repositoryKey(remote)).toBeNull();
	});

	test("drops a query and a fragment", () => {
		expect(repositoryKey("https://git.example.com/user/neod?token=x#y")).toBe(
			key,
		);
	});
});

describe("device protocol", () => {
	test("hello holds ids and names only", () => {
		const hello = { v: 1, folders: [{ localId: LOCAL, name: "neod" }] };
		expect(ok(HelloRequest, hello)).toBe(true);
		expect(ok(HelloRequest, { ...hello, v: 2 })).toBe(false);
		expect(ok(HelloRequest, { ...hello, path: "/x" })).toBe(false);
		for (const extra of ["path", "repository", "count"])
			expect(
				ok(HelloRequest, {
					v: 1,
					folders: [{ localId: LOCAL, name: "neod", [extra]: "x" }],
				}),
			).toBe(false);
		expect(
			ok(HelloRequest, { v: 1, folders: [{ localId: "x", name: "neod" }] }),
		).toBe(false);
		expect(
			ok(HelloRequest, {
				v: 1,
				folders: Array.from({ length: 501 }, () => ({
					localId: LOCAL,
					name: "neod",
				})),
			}),
		).toBe(false);
	});

	test("hello and answer replies", () => {
		const project = {
			localId: LOCAL,
			answer: null,
			older: null,
			revision: 0,
			now: 1,
		};
		expect(ok(HelloReply, { projects: [project] })).toBe(true);
		expect(ok(AnswerReply, { ...project, answer: "yes", older: false })).toBe(
			true,
		);
		expect(ok(HelloReply, { projects: [{ ...project, name: "n" }] })).toBe(
			false,
		);
	});

	test("answer takes a repository only with yes or facts and without a sign-in", () => {
		const base = { v: 1, localId: LOCAL, name: "neod" };
		const repository = "https://git.example.com/user/neod";
		for (const answer of ["yes", "facts"])
			expect(ok(AnswerRequest, { ...base, answer, repository })).toBe(true);
		for (const answer of ["no", "later"]) {
			expect(ok(AnswerRequest, { ...base, answer })).toBe(true);
			expect(ok(AnswerRequest, { ...base, answer, repository })).toBe(false);
		}
		expect(ok(AnswerRequest, { ...base, answer: "yes", older: true })).toBe(
			true,
		);
		for (const bad of [
			"https://user@git.example.com/user/neod",
			"https://user:pw@git.example.com/user/neod",
			"git@git.example.com:user/neod",
			"user:pw@git.example.com:user/neod",
			"https://git.example.com/user/neod?token=x",
			"https://git.example.com/user/neod#x",
			"/home/user/code/neod",
			"file:///srv/neod",
		])
			expect(
				ok(AnswerRequest, { ...base, answer: "yes", repository: bad }),
				bad,
			).toBe(false);
		expect(
			ok(AnswerRequest, {
				...base,
				answer: "yes",
				repository: "git.example.com:user/neod",
			}),
		).toBe(true);
		expect(ok(AnswerRequest, { ...base, answer: "yes", path: "/x" })).toBe(
			false,
		);
	});

	test("answer takes the folder as the app shows it, only with yes or facts", () => {
		const base = { v: 1, localId: LOCAL, name: "neod" };
		for (const folder of [
			"~",
			"~/code/neod",
			"~\\code\\neod",
			"/srv/work/neod",
			"D:\\work\\neod",
			"~/My Projects/B\u00fcro",
			`~/${"a".repeat(298)}`,
		]) {
			for (const answer of ["yes", "facts"])
				expect(ok(AnswerRequest, { ...base, answer, folder }), folder).toBe(
					true,
				);
			for (const answer of ["no", "later"])
				expect(ok(AnswerRequest, { ...base, answer, folder }), folder).toBe(
					false,
				);
		}
	});

	test.each([
		"",
		"/home/user/code/neod",
		"//home/user/code",
		" /home/user/code",
		"/Users/user/code",
		"/root",
		"/root/code",
		"C:\\Users\\user\\code",
		"c:\\users\\user",
		"C:/Users/user/code",
		"~/a\nb",
		"~/a\u0000b",
		"~/a\u200bb",
		"~/a\u202eb",
		`~/${"a".repeat(299)}`,
	])("answer refuses the folder %j", (folder) => {
		expect(
			ok(AnswerRequest, {
				v: 1,
				localId: LOCAL,
				name: "neod",
				answer: "yes",
				folder,
			}),
		).toBe(false);
	});

	test("rows may say how many still wait on the computer", () => {
		const request = { v: 1, localId: LOCAL, session: "s-1", rows: [] };
		for (const waiting of [0, 12, 1_000_000])
			expect(ok(RowsRequest, { ...request, waiting })).toBe(true);
		for (const waiting of [-1, 1.5, 1_000_001, "1", null])
			expect(ok(RowsRequest, { ...request, waiting }), String(waiting)).toBe(
				false,
			);
	});

	test("rows take at most 500 and a one-line title", () => {
		const request = { v: 1, localId: LOCAL, session: "s-1", rows: [row] };
		expect(ok(RowsRequest, request)).toBe(true);
		expect(ok(RowsRequest, { ...request, title: "Fix it" })).toBe(true);
		expect(ok(RowsRequest, { ...request, title: "a\nb" })).toBe(false);
		expect(ok(RowsRequest, { ...request, title: "a".repeat(201) })).toBe(false);
		expect(ok(RowsRequest, { ...request, session: "../x" })).toBe(false);
		expect(
			ok(RowsRequest, {
				...request,
				rows: Array.from({ length: 501 }, () => row),
			}),
		).toBe(false);
		expect(ok(RowsRequest, { ...request, project: "p" })).toBe(false);
	});

	test("rows are answered by counts or by a stop", () => {
		expect(ok(RowsReply, { stored: 2, known: 1 })).toBe(true);
		expect(ok(RowsReply, { stop: true, answer: "no" })).toBe(true);
		expect(ok(RowsReply, { stop: true, answer: null })).toBe(true);
		expect(ok(RowsReply, { stop: false, answer: "no" })).toBe(false);
		expect(ok(RowsReply, { stored: 1, known: 0, stop: true })).toBe(false);
	});

	test("connecting trades a code for a token", () => {
		expect(
			ok(ConnectRequest, {
				v: 1,
				code: "abcd-1234",
				name: "laptop",
				platform: "linux",
			}),
		).toBe(true);
		expect(
			ok(ConnectRequest, {
				v: 1,
				code: "abcd-1234",
				name: "a/b",
				platform: "linux",
			}),
		).toBe(false);
		expect(ok(ConnectReply, { device: "d-1", token: "neo_abc" })).toBe(true);
	});
});

describe("search and reading", () => {
	const passage = {
		address: "s-1/3",
		kind: "answer",
		text: "Caddy reload",
		marks: [[0, 5]],
	};

	test("the request is a text and filters", () => {
		expect(ok(MemorySearchRequest, { q: "caddy" })).toBe(true);
		expect(
			ok(MemorySearchRequest, {
				q: "caddy",
				project: "p-1",
				device: "d-1",
				since: 1,
				until: 2,
				kind: "command",
				cursor: "abc",
			}),
		).toBe(true);
		expect(ok(MemorySearchRequest, { q: "" })).toBe(false);
		expect(ok(MemorySearchRequest, { q: "a".repeat(501) })).toBe(false);
		expect(ok(MemorySearchRequest, { q: "a", limit: 1 })).toBe(false);
		// the same question in the other language
		expect(ok(MemorySearchRequest, { q: "a", also: "b" })).toBe(true);
		expect(ok(MemorySearchRequest, { q: "a", also: "" })).toBe(false);
		expect(ok(MemorySearchRequest, { q: "a", also: "b".repeat(501) })).toBe(
			false,
		);
	});

	test("a reply says when it searched by words only", () => {
		const reply = { conversations: [], rebuilding: false };
		expect(ok(MemorySearchReply, reply)).toBe(true);
		for (const meaning of ["loading", "off"])
			expect(ok(MemorySearchReply, { ...reply, meaning })).toBe(true);
		expect(ok(MemorySearchReply, { ...reply, meaning: "on" })).toBe(false);
	});

	test("marks stay inside the text", () => {
		expect(ok(Passage, passage)).toBe(true);
		for (const marks of [[[0, 13]], [[5, 5]], [[6, 5]], [[-1, 2]]])
			expect(ok(Passage, { ...passage, marks }), String(marks)).toBe(false);
		expect(ok(Passage, { ...passage, html: "<mark>" })).toBe(false);
		expect(ok(Passage, { ...passage, address: "s-1" })).toBe(false);
	});

	test("the answer is one entry per conversation", () => {
		const reply = {
			conversations: [
				{
					session: "s-1",
					title: "Caddy",
					project: "p-1",
					device: "d-1",
					at: 1,
					best: passage,
					more: [],
				},
			],
			rebuilding: false,
		};
		expect(ok(MemorySearchReply, reply)).toBe(true);
		expect(ok(MemorySearchReply, { ...reply, cursor: "next" })).toBe(true);
	});

	test("a conversation is rows with their numbers", () => {
		expect(
			ok(MemoryConversation, {
				session: "s-1",
				title: "Caddy",
				project: "p-1",
				device: "d-1",
				startedAt: 1,
				lastAt: 2,
				rows: [{ ...row, number: 1 }],
				next: null,
			}),
		).toBe(true);
	});
});

describe("the app's views", () => {
	const summary = {
		id: "p-1",
		name: "neod",
		repository: "git.example.com/user/neod",
		blocked: false,
		sameRepositoryAs: null,
		computers: [
			{
				device: "d-1",
				answer: null,
				older: null,
				folder: null,
				sessions: 0,
				bytes: 0,
				keepPending: false,
			},
		],
		sessions: 0,
		bytes: 0,
		lastAt: null,
	};

	test("a project with its sessions", () => {
		expect(ok(MemoryProjectDetail, { ...summary, latest: [] })).toBe(true);
		expect(
			ok(MemoryProjectDetail, { ...summary, latest: [], path: "~/x" }),
		).toBe(false);
	});

	test("whether neod takes what computers send, and why not", () => {
		for (const reason of [
			null,
			"list-missing",
			"list-damaged",
			"disk-full",
			"nas-away",
		])
			expect(ok(MemoryReceiving, { open: reason === null, reason })).toBe(true);
		expect(ok(MemoryReceiving, { open: false, reason: "/mnt/neo/x" })).toBe(
			false,
		);
	});

	test("a computer", () => {
		expect(
			ok(MemoryComputer, {
				id: "d-1",
				name: "laptop",
				platform: "linux",
				createdAt: 1,
				lastSeenAt: null,
				waiting: null,
				sends: ["p-1"],
				granted: [],
				removedAt: null,
				sessions: 0,
				bytes: 0,
			}),
		).toBe(true);
	});

	test("conversations are kept 12 months on neod's disk unless set otherwise", () => {
		expect(MemorySettings.parse({})).toEqual({
			keepMonths: 12,
			location: "disk",
		});
		expect(MemorySettings.parse({ keepMonths: null }).keepMonths).toBeNull();
		for (const keepMonths of [3, 6, 12, 24])
			expect(ok(MemorySettings, { keepMonths })).toBe(true);
		for (const keepMonths of [0, 1, 36, "12"])
			expect(ok(MemorySettings, { keepMonths })).toBe(false);
		expect(ok(MemorySettings, { location: "cloud" })).toBe(false);
	});

	test("the storage overview", () => {
		const index = {
			model: { state: "downloading", doneBytes: 1, totalBytes: 2 },
			rowsLeft: 3,
			meaningLeft: 4,
			meaningTotal: 9,
			secondsLeft: null,
			paused: "disk-full",
			setAside: 0,
		};
		for (const paused of [null, "hardware-check", "unavailable"])
			expect(ok(MemoryIndexStatus, { ...index, paused })).toBe(true);
		expect(ok(MemoryIndexStatus, { ...index, paused: "tired" })).toBe(false);
		expect(ok(MemoryIndexStatus, { ...index, secondsLeft: -1 })).toBe(false);
		expect(ok(MemoryIndexStatus, { ...index, session: "s" })).toBe(false);
		expect(
			ok(MemoryStorage, {
				index,
				sessions: 1,
				projects: 1,
				bytes: 10,
				indexBytes: 3,
				freeBytes: null,
				nasFolder: null,
				settings: { keepMonths: 12, location: "disk" },
				move: null,
				rebuildPercent: null,
				exportPercent: null,
			}),
		).toBe(true);
	});

	test("what is deleted: a project, a computer, an age or everything", () => {
		expect(ok(MemoryDelete, { by: "project", project: "p-1" })).toBe(true);
		expect(
			ok(MemoryDelete, { by: "project", project: "p-1", devices: ["d-1"] }),
		).toBe(true);
		expect(ok(MemoryDelete, { by: "device", device: "d-1" })).toBe(true);
		for (const months of [1, 3, 6])
			expect(ok(MemoryDelete, { by: "age", months })).toBe(true);
		expect(ok(MemoryDelete, { by: "everything" })).toBe(true);
		expect(ok(MemoryDelete, { by: "age", months: 0 })).toBe(false);
		expect(ok(MemoryDelete, { by: "everything", project: "p-1" })).toBe(false);
	});
});

describe("the ground of the feature", () => {
	test("is a feature, a token kind and a secret name", () => {
		expect(FeatureId.options).toContain("memory");
		expect(ApiTokenKind.options).toContain("memory-device");
		expect(memoryKeyName("p-1")).toBe("memory/project/p-1");
	});

	test("the generic token page cannot make a computer's token", () => {
		expect(ok(CreateTokenInput, { name: "x", kind: "memory-device" })).toBe(
			false,
		);
		expect(ok(CreateTokenInput, { name: "x", kind: "drop-upload" })).toBe(true);
	});

	test("the preset never opens Memory from the tunnel", () => {
		expect(PRESET.levels.memory).toEqual({
			lan: "full",
			tailscale: "full",
			internet: "hidden",
		});
	});
});
