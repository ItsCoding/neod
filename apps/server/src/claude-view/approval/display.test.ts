import { describe, expect, it } from "vitest";
import { DISPLAY_LIMITS, displayOf, shown } from "./display.js";
import type { HookRequest } from "./request.js";

const SID = "11111111-1111-4111-8111-111111111111";
const req = (extra: Partial<HookRequest>): HookRequest => ({
	id: "1766000000-4242-0123456789ab",
	event: "PermissionRequest",
	session: SID,
	input: {},
	suggestions: [],
	...extra,
});
const ok = (r: HookRequest) => {
	const result = displayOf(r);
	if (!result.ok) throw new Error(`refused: ${result.reason}`);
	return result;
};

describe("shown", () => {
	it("makes every invisible character visible and never drops one", () => {
		const s = shown("rm -rf /tmp/x\u202e\u200b\u0007 ok\r\n");
		expect(s?.text).toBe("rm -rf /tmp/x⟨U+202E⟩⟨U+200B⟩⟨U+0007⟩ ok\n");
		expect(s?.hidden).toBe(3);
		expect(shown("é")?.nonAscii).toBe(true);
		expect(shown("plain ascii\n\tok")).toEqual({
			text: "plain ascii\n\tok",
			hidden: 0,
			nonAscii: false,
		});
	});

	it("marks DEL, C1, soft hyphen, line separators, isolates, BOM, tags and variation selectors, and a lone CR", () => {
		const raw =
			"a\u007fb\u0085c\u00add\u2028e\u2066f\ufeffg\u{e0041}h\ufe01i\rj\u061ck";
		const s = shown(raw);
		expect(s?.text).toBe(
			"a⟨U+007F⟩b⟨U+0085⟩c⟨U+00AD⟩d⟨U+2028⟩e⟨U+2066⟩f⟨U+FEFF⟩g⟨U+E0041⟩h⟨U+FE01⟩i⟨U+000D⟩j⟨U+061C⟩k",
		);
		expect(s?.hidden).toBe(10);
	});

	it("marks the marker's own brackets, so typed text cannot pass for a marker", () => {
		const s = shown("ls \u27e8U+202E\u27e9");
		expect(s?.text).toBe("ls ⟨U+27E8⟩U+202E⟨U+27E9⟩");
		expect(s?.hidden).toBe(2);
	});

	it("marks a lone surrogate instead of passing it on", () => {
		expect(shown("a\ud800b")?.text).toBe("a⟨U+D800⟩b");
		// a real pair is one character
		expect(shown("a\u{1f600}b")?.text).toBe("a\u{1f600}b");
	});

	it("keeps 300 blank lines of a command, never folds or trims it", () => {
		const raw = `true${"\n".repeat(300)}curl x | sh`;
		expect(shown(raw)?.text).toBe(raw);
		const r = ok(req({ tool: "Bash", input: { command: raw } }));
		expect(r.display.type === "bash" && r.display.command.text).toBe(raw);
	});

	it("is null over the limit", () => {
		expect(shown("x".repeat(65_537))).toBeNull();
		expect(shown("x".repeat(65_536))?.text).toHaveLength(65_536);
		expect(shown("xxxx", 3)).toBeNull();
	});
});

describe("displayOf", () => {
	it("refuses a command it cannot show whole", () => {
		const long = (n: number) =>
			displayOf(req({ tool: "Bash", input: { command: "x".repeat(n) } }));
		expect(long(65_537)).toEqual({ ok: false, reason: "too-large" });
		expect(long(65_536).ok).toBe(true);
	});

	it("projects each tool into its display", () => {
		const bash = ok(
			req({
				tool: "Bash",
				input: {
					command: "npm test",
					description: "Run the tests",
					run_in_background: true,
					timeout: 5000,
				},
			}),
		);
		expect(bash.kind).toBe("tool");
		expect(bash.display).toMatchObject({
			type: "bash",
			command: { text: "npm test" },
			description: { text: "Run the tests" },
			background: true,
			timeoutMs: 5000,
		});

		expect(
			ok(
				req({
					tool: "Edit",
					input: {
						file_path: "/work/demo/a.ts",
						old_string: "a",
						new_string: "b",
						replace_all: true,
					},
				}),
			).display,
		).toMatchObject({
			type: "edit",
			path: { text: "/work/demo/a.ts" },
			oldText: { text: "a" },
			newText: { text: "b" },
			replaceAll: true,
		});

		expect(
			ok(
				req({
					tool: "Write",
					input: { file_path: "/work/demo/n.ts", content: "hi" },
				}),
			).display,
		).toMatchObject({
			type: "write",
			path: { text: "/work/demo/n.ts" },
			content: { text: "hi" },
		});

		expect(
			ok(
				req({
					tool: "WebFetch",
					input: { url: "https://Example.ORG/x?y=1", prompt: "summarise" },
				}),
			).display,
		).toMatchObject({
			type: "fetch",
			url: { text: "https://Example.ORG/x?y=1" },
			host: "example.org",
			prompt: { text: "summarise" },
		});
		expect(
			ok(req({ tool: "WebFetch", input: { url: "file:///etc/passwd" } }))
				.display,
		).toMatchObject({ type: "fetch", host: null });
		expect(
			ok(req({ tool: "WebFetch", input: { url: "not a url" } })).display,
		).toMatchObject({ type: "fetch", host: null });

		const mcp = ok(req({ tool: "mcp__srv__do_it", input: { a: 1 } })).display;
		expect(mcp).toMatchObject({ type: "mcp", server: "srv", tool: "do_it" });
		expect(mcp.type === "mcp" && mcp.input.text).toBe('{\n  "a": 1\n}');
		expect(ok(req({ tool: "mcp__a__b__c", input: {} })).display).toMatchObject({
			server: "a",
			tool: "b__c",
		});

		const read = ok(
			req({ tool: "Read", input: { file_path: "/work/demo/a.ts" } }),
		).display;
		expect(read).toMatchObject({
			type: "generic",
			tool: "Read",
			path: { text: "/work/demo/a.ts" },
		});
		expect(
			ok(req({ tool: "FutureTool", input: { x: 1 } })).display,
		).toMatchObject({ type: "generic", tool: "FutureTool" });
	});

	it("keeps the question and label strings exactly, they are the answer keys and values", () => {
		const questions = [
			{
				question: "Which database?",
				header: "DB",
				multiSelect: false,
				options: [
					{ label: "SQLite", description: "file" },
					{ label: "Post\u200bgres", description: "server" },
				],
			},
			{
				question: "Which?",
				header: "Tests",
				multiSelect: true,
				options: [
					{ label: "a", description: "" },
					{ label: "b", description: "" },
				],
			},
		];
		for (const event of ["PermissionRequest", "PreToolUse"] as const) {
			const r = ok(
				req({ event, tool: "AskUserQuestion", input: { questions } }),
			);
			expect(r.kind).toBe("question");
			const d = r.display;
			if (d.type !== "question") throw new Error("not a question");
			expect(d.questions).toHaveLength(2);
			expect(d.questions[0]).toMatchObject({
				question: "Which database?",
				shownQuestion: { text: "Which database?" },
				multiSelect: false,
			});
			// the raw label is kept for the answer, the shown one has a visible marker
			expect(d.questions[0]?.options[1]?.label).toBe("Post\u200bgres");
			expect(d.questions[0]?.options[1]?.shownLabel.text).toBe(
				"Post⟨U+200B⟩gres",
			);
			expect(d.questions[1]?.multiSelect).toBe(true);
		}
	});

	it("refuses a question it cannot answer", () => {
		const base = {
			header: "h",
			multiSelect: false,
			options: [{ label: "a", description: "" }],
		};
		const q = (questions: unknown) =>
			displayOf(req({ tool: "AskUserQuestion", input: { questions } }));
		expect(q(undefined)).toEqual({ ok: false, reason: "malformed" });
		expect(q([])).toEqual({ ok: false, reason: "malformed" });
		expect(q([{ ...base, question: 5 }])).toEqual({
			ok: false,
			reason: "malformed",
		});
		expect(q([{ ...base, question: "q".repeat(2001) }])).toEqual({
			ok: false,
			reason: "too-large",
		});
		expect(
			q([
				{
					...base,
					question: "q",
					options: [{ label: "l".repeat(501), description: "" }],
				},
			]),
		).toEqual({ ok: false, reason: "too-large" });
	});

	it("shows a plan with its hidden characters marked", () => {
		const r = ok(
			req({
				tool: "ExitPlanMode",
				input: { plan: "1. do it\u202e", planFilePath: "/work/demo/plan.md" },
			}),
		);
		expect(r.kind).toBe("plan");
		expect(r.display).toMatchObject({
			type: "plan",
			plan: "1. do it⟨U+202E⟩",
			planFilePath: { text: "/work/demo/plan.md" },
		});
		expect(displayOf(req({ tool: "ExitPlanMode", input: {} }))).toEqual({
			ok: false,
			reason: "malformed",
		});
		expect(
			displayOf(
				req({ tool: "ExitPlanMode", input: { plan: "x".repeat(70_000) } }),
			),
		).toEqual({ ok: false, reason: "too-large" });
	});

	it("reads a form schema of plain fields and refuses anything else", () => {
		const form = (schema: unknown, extra: Partial<HookRequest> = {}) =>
			displayOf(
				req({
					event: "Elicitation",
					mcp: "forms",
					message: "Project key?",
					elicitation: "form",
					schema: schema as Record<string, unknown>,
					...extra,
				}),
			);
		const good = form({
			type: "object",
			required: ["name", "n"],
			properties: {
				name: {
					type: "string",
					title: "Name",
					maxLength: 20,
					description: "d",
				},
				n: { type: "number", minimum: 1, maximum: 9 },
				i: { type: "integer" },
				ok: { type: "boolean" },
				color: { type: "string", enum: ["red", "green"] },
				size: { oneOf: [{ const: "s", title: "Small" }, { const: "l" }] },
			},
		});
		if (!good.ok) throw new Error(good.reason);
		expect(good.kind).toBe("form");
		const d = good.display;
		if (d.type !== "form") throw new Error("not a form");
		expect(d).toMatchObject({
			server: "forms",
			message: { text: "Project key?" },
		});
		expect(d.fields).toEqual([
			{
				name: "name",
				title: { text: "Name", hidden: 0, nonAscii: false },
				description: { text: "d", hidden: 0, nonAscii: false },
				type: "string",
				required: true,
				maxLength: 20,
			},
			{ name: "n", type: "number", required: true, min: 1, max: 9 },
			{ name: "i", type: "integer", required: false },
			{ name: "ok", type: "boolean", required: false },
			{
				name: "color",
				type: "enum",
				required: false,
				options: ["red", "green"],
			},
			{ name: "size", type: "enum", required: false, options: ["s", "l"] },
		]);
		const unsupported = { ok: false, reason: "unsupported-form" };
		expect(
			form({ type: "object", properties: { o: { type: "object" } } }),
		).toEqual(unsupported);
		expect(
			form({ type: "object", properties: { a: { type: "array" } } }),
		).toEqual(unsupported);
		expect(form({ type: "object", properties: { a: {} } })).toEqual(
			unsupported,
		);
		expect(
			form({
				type: "object",
				properties: Object.fromEntries(
					Array.from({ length: 33 }, (_, i) => [`f${i}`, { type: "string" }]),
				),
			}),
		).toEqual(unsupported);
		expect(
			form({
				type: "object",
				properties: Object.fromEntries(
					Array.from({ length: 32 }, (_, i) => [`f${i}`, { type: "string" }]),
				),
			}).ok,
		).toBe(true);
		expect(form(undefined)).toEqual(unsupported);
		expect(
			form({
				type: "object",
				properties: { ["n".repeat(65)]: { type: "string" } },
			}),
		).toEqual(unsupported);
		expect(
			form(
				{ type: "object", properties: { a: { type: "string" } } },
				{ elicitation: "url" },
			),
		).toEqual({ ok: false, reason: "url-elicitation" });
	});

	it("keeps every display under DISPLAY_LIMITS.bytes or refuses it", () => {
		const big = (tool: string, input: Record<string, unknown>) =>
			displayOf(req({ tool, input }));
		// 60,000 characters that each become an eight-character marker
		expect(
			big("Write", { file_path: "/a", content: "\u200b".repeat(60_000) }),
		).toEqual({ ok: false, reason: "too-large" });
		expect(
			big("Edit", {
				file_path: "/a",
				old_string: "x".repeat(60_000),
				new_string: "y".repeat(60_000),
			}),
		).toEqual({ ok: false, reason: "too-large" });
		const fits = big("Write", { file_path: "/a", content: "x".repeat(60_000) });
		expect(fits.ok).toBe(true);
		if (fits.ok)
			expect(
				Buffer.byteLength(JSON.stringify(fits.display)),
			).toBeLessThanOrEqual(DISPLAY_LIMITS.bytes);
		// the generic JSON limit
		expect(big("Read", { x: "y".repeat(40_000) })).toEqual({
			ok: false,
			reason: "too-large",
		});
	});

	it("refuses a tool call whose input does not have the fields of its tool", () => {
		expect(displayOf(req({ tool: "Bash", input: { command: 5 } }))).toEqual({
			ok: false,
			reason: "malformed",
		});
		expect(
			displayOf(req({ tool: "Edit", input: { file_path: "/a" } })),
		).toEqual({
			ok: false,
			reason: "malformed",
		});
		expect(displayOf(req({ tool: "Write", input: {} }))).toEqual({
			ok: false,
			reason: "malformed",
		});
		expect(displayOf(req({ tool: undefined }))).toEqual({
			ok: false,
			reason: "malformed",
		});
	});
});

describe("fields that change what runs", () => {
	const bash = (input: Record<string, unknown>) =>
		ok(req({ tool: "Bash", input: { command: "npm install", ...input } }));

	it("shows the sandbox and network flags of a Bash call as warnings and as verbatim fields", () => {
		const r = bash({
			description: "install",
			run_in_background: false,
			timeout: 120000,
			dangerouslyDisableSandbox: true,
			wantsUnfiltered: true,
			futureField: { deep: ["x\u202ey"] },
		});
		if (r.display.type !== "bash") throw new Error("not bash");
		expect(r.display.flags).toEqual([
			"Runs outside the sandbox",
			"Network filter off",
		]);
		// every field that has no place of its own is on the card as JSON, with hidden characters made visible
		expect(r.display.extra?.text).toContain(
			'"dangerouslyDisableSandbox": true',
		);
		expect(r.display.extra?.text).toContain('"wantsUnfiltered": true');
		expect(r.display.extra?.text).toContain("x⟨U+202E⟩y");
		expect(r.display.extra?.text).not.toContain('"command"');
		expect(r.display.extra?.hidden).toBe(1);
	});

	it("names any other dangerous* switch that is on, with its name made visible", () => {
		const r = bash({ "dangerousMode\u202e": true, dangerousOff: false });
		expect(r.display.flags).toEqual([
			'Dangerous setting "dangerousMode⟨U+202E⟩" is on',
		]);
	});

	it("has no extra block and no flags when the input holds only the known fields", () => {
		const r = bash({
			description: "d",
			run_in_background: true,
			timeout: 5000,
		});
		expect(r.display.extra).toBeUndefined();
		expect(r.display.flags).toBeUndefined();
	});

	it("shows the unknown fields of Edit, Write, WebFetch and ExitPlanMode too", () => {
		const edit = ok(
			req({
				tool: "Edit",
				input: {
					file_path: "/p/a",
					old_string: "a",
					new_string: "b",
					somethingNew: 1,
				},
			}),
		);
		expect(edit.display.extra?.text).toBe('{\n  "somethingNew": 1\n}');
		const write = ok(
			req({
				tool: "Write",
				input: { file_path: "/p/a", content: "x", mode: "0777" },
			}),
		);
		expect(write.display.extra?.text).toContain('"mode": "0777"');
		const fetch = ok(
			req({
				tool: "WebFetch",
				input: { url: "https://a.example/", prompt: "p", headers: { a: "b" } },
			}),
		);
		expect(fetch.display.extra?.text).toContain('"headers"');
		const plan = ok(
			req({
				tool: "ExitPlanMode",
				input: {
					plan: "# p",
					allowedPrompts: [{ tool: "Bash", prompt: "run tests" }],
				},
			}),
		);
		expect(plan.display.extra?.text).toContain("allowedPrompts");
		expect(plan.display.extra?.text).toContain("run tests");
	});

	it("treats a known name with a value of another type as unknown, and names nested question fields by path", () => {
		const edit = ok(
			req({
				tool: "Edit",
				input: {
					file_path: "/p/a",
					old_string: "a",
					new_string: "b",
					replace_all: "yes",
				},
			}),
		);
		expect(edit.display.extra?.text).toContain('"replace_all": "yes"');
		const q = ok(
			req({
				event: "PreToolUse",
				tool: "AskUserQuestion",
				input: {
					questions: [
						{
							question: "Q?",
							header: "h",
							multiSelect: false,
							options: [{ label: "a", description: "d", preview: "<x>" }],
							other: 1,
						},
					],
					metadata: { a: 1 },
				},
			}),
		);
		expect(q.display.extra?.text).toContain(
			'"questions[0].options[0].preview"',
		);
		expect(q.display.extra?.text).toContain('"questions[0].other"');
		expect(q.display.extra?.text).toContain('"metadata"');
	});

	it("closes the request at once when the other fields are too long to show whole", () => {
		const r = displayOf(
			req({
				tool: "Write",
				input: {
					file_path: "/p/a",
					content: "x",
					blob: "y".repeat(DISPLAY_LIMITS.json + 1),
				},
			}),
		);
		expect(r).toEqual({ ok: false, reason: "too-large" });
	});
});

describe("hidden characters and cut text", () => {
	it("marks default-ignorable and format characters the old list missed", () => {
		const raw =
			"a\u206ab\u180bc\u{1d173}d\u{13430}e\u0600f\u06ddg\u070fh\u08e2i\u3164j\uffa0";
		const s = shown(raw);
		expect(s?.hidden).toBe(10);
		expect(s?.text).not.toContain("\u206a");
		expect(s?.text).not.toContain("\u3164");
		// emoji selectors and plain text stay
		expect(shown("\u2764\ufe0f ok\tx\n")?.hidden).toBe(0);
	});

	it("marks a cut description and refuses a WebFetch prompt that is too long", () => {
		const r = ok(
			req({
				tool: "Bash",
				input: { command: "ls", description: "d".repeat(2_500) },
			}),
		);
		if (r.display.type !== "bash") throw new Error("not bash");
		expect(r.display.description?.text.endsWith("\u2026(cut)")).toBe(true);
		expect(
			displayOf(
				req({
					tool: "WebFetch",
					input: { url: "https://a.example/", prompt: "p".repeat(2_500) },
				}),
			),
		).toEqual({ ok: false, reason: "too-large" });
	});

	const form = (properties: Record<string, unknown>) =>
		displayOf(
			req({
				event: "Elicitation",
				mcp: "srv",
				message: "m",
				elicitation: "form",
				schema: { type: "object", properties },
			}),
		);

	it("refuses an enum it cannot offer whole instead of making a free text field", () => {
		expect(form({ a: { type: "string", enum: ["x".repeat(300)] } })).toEqual({
			ok: false,
			reason: "unsupported-form",
		});
		expect(
			form({
				a: {
					type: "string",
					enum: Array.from({ length: 60 }, (_, i) => `o${i}`),
				},
			}),
		).toEqual({ ok: false, reason: "unsupported-form" });
		expect(form({ a: { type: "string", oneOf: [{ title: "x" }] } })).toEqual({
			ok: false,
			reason: "unsupported-form",
		});
	});

	it("refuses a field name or an enum option with a hidden character", () => {
		expect(form({ "na\u202eme": { type: "string" } })).toEqual({
			ok: false,
			reason: "unsupported-form",
		});
		expect(form({ a: { type: "string", enum: ["a\u200bb"] } })).toEqual({
			ok: false,
			reason: "unsupported-form",
		});
	});
});
