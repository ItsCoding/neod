import { describe, expect, it } from "vitest";
import {
	claudeCode,
	computer,
	HOME,
	Neod,
	OPTIONS,
	pass,
	write,
} from "./mod-memory-harness.js";

// The headless command the `neod` program calls: what a folder is, the ticked list, and nothing of it answered or sent before
// neod confirmed the list.

const RUN = `${HOME}/.config/neo/neod-run`;
const ALPHA = `${HOME}/work/alpha`;
const ALPHA_DIR = `${HOME}/.claude/projects/-home-user-work-alpha`;
const OLD = `${ALPHA_DIR}/33333333-3333-4333-8333-333333333333.jsonl`;
const SAID = "please add the list of beds to the plan";

const folder = (path: string, more: object = {}) => ({
	path,
	dirs: [`${HOME}/.claude/projects/${path.replace(/[^A-Za-z0-9]/g, "-")}`],
	sessions: 1,
	notes: null,
	...more,
});

function setup() {
	const neod = new Neod();
	const pc = computer();
	pc.root = RUN;
	pc.interactive = false;
	pc.folders.add(ALPHA);
	pc.folders.add(HOME);
	// a folder with something in it, so that a later session finds it the same folder
	write(pc, `${ALPHA}/plan.md`, "beds", pc.now - 7_200_000);
	write(
		pc,
		OLD,
		`${JSON.stringify({ type: "user", uuid: "aaaaaaaa-0000-4000-8000-000000000001", timestamp: new Date(pc.now - 3_600_000).toISOString(), cwd: ALPHA, origin: { kind: "human" }, message: { role: "user", content: SAID } })}\n`,
		pc.now - 3_600_000,
	);
	return { neod, pc };
}

let made = 0;
/** One run of the command, as `neod` starts it: a new session in its own folder. */
async function ask(
	{ pc, neod }: ReturnType<typeof setup>,
	request: object,
	options: Record<string, unknown> = OPTIONS,
) {
	const file = `${RUN}/request-${++made}.json`;
	write(pc, file, JSON.stringify(request));
	const session = claudeCode(pc, neod, options);
	await session.start();
	const { text = "" } = await session.command("neo-tool", file);
	expect(text.startsWith("neod-tool:")).toBe(true);
	return JSON.parse(text.slice("neod-tool:".length));
}

const projects = (pc: ReturnType<typeof computer>) =>
	Object.values(
		JSON.parse(pc.store.get("projects")?.value ?? "{}") as Record<
			string,
			{ name: string; answer: string | null; older: boolean | null }
		>,
	);

const ticked = folder(ALPHA, { answer: "yes", older: true });

describe("the neod command's look", () => {
	it("says what each folder is and why one cannot be ticked", async () => {
		const at = setup();
		const reply = await ask(at, {
			do: "look",
			folders: [folder(ALPHA), folder(HOME), folder(`${HOME}/work/gone`)],
		});
		expect(reply.folders).toMatchObject([
			{ path: ALPHA, name: "alpha", answer: null },
			{ path: HOME, left: "home" },
			{ path: `${HOME}/work/gone`, left: "gone" },
		]);
		expect(projects(at.pc)).toEqual([]);
		expect(at.neod.paths()).not.toContain("rows");
		expect(at.neod.paths()).not.toContain("list");
	});
});

describe("the neod command's list", () => {
	it("answers nothing until neod confirmed it, then takes it over, older conversations with it", async () => {
		const at = setup();
		const sent = await ask(at, { do: "propose", items: [ticked] });
		expect(sent).toMatchObject({ ok: true, projects: 1 });
		expect(at.neod.lists[0]).toMatchObject([
			{ name: "alpha", answer: "yes", older: true, sessions: 1 },
		]);
		expect(await ask(at, { do: "check" })).toMatchObject({ state: "waiting" });
		expect(projects(at.pc)).toEqual([]);
		expect(at.neod.paths()).not.toContain("answer");
		expect(at.neod.paths()).not.toContain("rows");

		at.neod.listState = "confirmed";
		expect(await ask(at, { do: "check" })).toMatchObject({
			state: "confirmed",
			applied: 1,
		});
		expect(projects(at.pc)).toMatchObject([
			{ name: "alpha", answer: "yes", older: true },
		]);
		expect(at.neod.paths()).toContain("answer");
		expect(await ask(at, { do: "check" })).toMatchObject({ state: "none" });

		// the next session in the project sends what was there before
		at.pc.folders.add(ALPHA);
		at.pc.root = ALPHA;
		at.pc.dir = ALPHA_DIR;
		at.pc.interactive = true;
		await claudeCode(at.pc, at.neod).start();
		await pass(at.pc, 5_000);
		expect(JSON.stringify(at.neod.sent)).toContain(SAID);
	});

	it("drops a refused list", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "refused";
		expect(await ask(at, { do: "check" })).toMatchObject({ state: "refused" });
		expect(projects(at.pc)).toEqual([]);
		expect(await ask(at, { do: "check" })).toMatchObject({ state: "none" });
	});

	it("keeps a No given meanwhile", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		await ask(at, { do: "check" });
		const stored = JSON.parse(at.pc.store.get("projects")?.value ?? "{}");
		for (const project of Object.values(stored) as { answer: string }[])
			project.answer = "no";
		at.pc.store.set("projects", { value: JSON.stringify(stored), version: 99 });

		at.neod.listState = "waiting";
		const again = await ask(at, { do: "propose", items: [ticked] });
		expect(again).toMatchObject({ ok: false, why: "nothing" });
		const seen = await ask(at, { do: "look", folders: [folder(ALPHA)] });
		expect(seen.folders[0]).toMatchObject({ answer: "no", left: "no" });
	});

	const BETA = `${HOME}/work/beta`;
	const beta = folder(BETA, { answer: "yes", older: false });

	/** Changes the stored projects as an answer given meanwhile would. */
	const change = (
		pc: ReturnType<typeof computer>,
		edit: (project: Record<string, unknown>) => void,
	) => {
		const stored = JSON.parse(pc.store.get("projects")?.value ?? "{}");
		for (const project of Object.values(stored))
			edit(project as Record<string, unknown>);
		pc.store.set("projects", { value: JSON.stringify(stored), version: 99 });
	};

	const two = (at: ReturnType<typeof setup>) => {
		at.pc.folders.add(BETA);
		write(at.pc, `${BETA}/notes.md`, "n", at.pc.now - 7_200_000);
	};

	it("does not apply to a folder that is not what was ticked", async () => {
		const at = setup();
		two(at);
		await ask(at, { do: "propose", items: [ticked, beta] });
		// something else stands where beta was
		at.pc.files.delete(`${BETA}/notes.md`);
		write(at.pc, `${BETA}/other.txt`, "another thing", at.pc.now);
		at.neod.listState = "confirmed";
		expect(await ask(at, { do: "check" })).toMatchObject({
			state: "confirmed",
			applied: 1,
			skipped: 1,
		});
		expect(
			projects(at.pc)
				.filter((p) => p.answer === "yes")
				.map((p) => p.name),
		).toEqual(["alpha"]);
	});

	it("looks again for the reasons to leave a folder out", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		// the folder now leads to the home folder
		at.pc.links.set(ALPHA, HOME);
		at.neod.listState = "confirmed";
		expect(await ask(at, { do: "check" })).toMatchObject({
			applied: 0,
			skipped: 1,
		});
		expect(projects(at.pc).filter((p) => p.answer === "yes")).toEqual([]);
	});

	it("never loosens an answer given after the list was made", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		await ask(at, { do: "check" });
		change(at.pc, (p) => {
			p.answer = "facts";
		});
		// the list is made while the answer is "only facts": ticking Yes then is meant
		at.neod.listState = "waiting";
		await ask(at, { do: "propose", items: [ticked] });
		change(at.pc, (p) => {
			p.answer = "no";
		});
		at.neod.listState = "confirmed";
		expect(await ask(at, { do: "check" })).toMatchObject({ applied: 0 });
		expect(projects(at.pc).map((p) => p.answer)).toContain("no");
	});

	it("keeps an Only facts given while the list waited", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		await ask(at, { do: "check" });
		change(at.pc, (p) => {
			p.answer = null;
		});
		at.neod.listState = "waiting";
		await ask(at, { do: "propose", items: [ticked] });
		change(at.pc, (p) => {
			p.answer = "facts";
		});
		at.neod.listState = "confirmed";
		expect(await ask(at, { do: "check" })).toMatchObject({
			applied: 0,
			skipped: 1,
		});
		expect(projects(at.pc).map((p) => p.answer)).not.toContain("yes");
	});

	it("is applied by the command's own run only, never inside a session", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		at.pc.root = ALPHA;
		at.pc.dir = ALPHA_DIR;
		at.pc.interactive = true;
		await claudeCode(at.pc, at.neod).start();
		await pass(at.pc, 5_000);
		expect(projects(at.pc).map((p) => p.answer)).not.toContain("yes");
	});

	it("leaves out a link to a No folder or home, and what lies above them", async () => {
		const at = setup();
		two(at);
		await ask(at, { do: "propose", items: [beta] });
		at.neod.listState = "confirmed";
		await ask(at, { do: "check" });
		change(at.pc, (p) => {
			p.answer = "no";
		});
		at.pc.links.set(`${HOME}/work/link`, BETA);
		at.pc.links.set(`${HOME}/work/me`, HOME);
		at.pc.folders.add(`${HOME}/work`);
		at.pc.folders.add("/home");
		const seen = await ask(at, {
			do: "look",
			folders: [
				folder(`${HOME}/work/link`),
				folder(`${HOME}/work/me`),
				folder(`${HOME}/work`),
				folder("/home"),
			],
		});
		expect(seen.folders.map((f: { left?: string }) => f.left)).toEqual([
			"no",
			"home",
			"above-no",
			"above-home",
		]);
	});

	it("keeps the list while neod has not been told of everything, so that the notes are not lost", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [{ ...ticked, notes: 3 }] });
		at.neod.listState = "confirmed";
		at.neod.down.add("answer");
		expect(await ask(at, { do: "check" })).toMatchObject({
			applied: 0,
			unsent: 1,
		});
		expect(at.neod.took).toEqual([]);
		at.neod.down.clear();
		expect(await ask(at, { do: "check" })).toMatchObject({
			applied: 1,
			unsent: 0,
		});
		expect(at.neod.took).toHaveLength(1);
		expect(await ask(at, { do: "check" })).toMatchObject({ state: "none" });
	});

	it("holds one project whose .env cannot be read, and sends the others", async () => {
		const at = setup();
		two(at);
		const betaDir = `${HOME}/.claude/projects/-home-user-work-beta`;
		write(
			at.pc,
			`${betaDir}/44444444-4444-4444-8444-444444444444.jsonl`,
			`${JSON.stringify({ type: "user", uuid: "cccccccc-0000-4000-8000-000000000001", timestamp: new Date(at.pc.now - 1000).toISOString(), cwd: BETA, origin: { kind: "human" }, message: { role: "user", content: "a line of beta" } })}\n`,
			at.pc.now - 1000,
		);
		write(
			at.pc,
			`${BETA}/.env`,
			"KEY=value-not-to-be-read",
			at.pc.now - 7_200_000,
		);
		at.pc.unreadable.add(`${BETA}/.env`);
		await ask(at, {
			do: "propose",
			items: [ticked, { ...beta, older: true }],
		});
		at.neod.listState = "confirmed";
		const piece = await ask(at, { do: "import", skip: [] });
		expect(piece.held).toHaveLength(1);
		expect(piece.failed).toEqual([]);
		expect(JSON.stringify(at.neod.sent)).toContain(SAID);
		expect(JSON.stringify(at.neod.sent)).not.toContain("a line of beta");
	});

	it("is taken over once when two commands ask at the same time", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		const both = await Promise.all([
			ask(at, { do: "check" }),
			ask(at, { do: "check" }),
		]);
		for (const reply of both) expect(reply.ok).toBe(true);
		expect(projects(at.pc)).toMatchObject([
			{ name: "alpha", answer: "yes", older: true },
		]);
		expect(projects(at.pc)).toHaveLength(1);
		expect([...at.neod.answers.values()].map((a) => a.answer)).toEqual(["yes"]);
		expect(await ask(at, { do: "check" })).toMatchObject({ state: "none" });
	});

	it("gives the computer's access back when asked to", async () => {
		const at = setup();
		expect(await ask(at, { do: "leave" })).toMatchObject({ ok: true });
		expect(at.neod.left).toBe(1);
	});

	it("goes on past a folder that cannot be looked at", async () => {
		const at = setup();
		at.pc.unreadable.add(`${HOME}/work/broken`);
		at.pc.folders.add(`${HOME}/work/broken`);
		const seen = await ask(at, {
			do: "look",
			folders: [folder(`${HOME}/work/broken`), folder(ALPHA)],
		});
		expect(seen.folders).toHaveLength(2);
		expect(seen.folders[1]).toMatchObject({ name: "alpha" });
	});

	it("sends in pieces when asked to import, and says how far it is", async () => {
		const at = setup();
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		const piece = await ask(at, { do: "import", skip: [] });
		expect(piece).toMatchObject({ ok: true, list: "confirmed" });
		expect(piece.projects).toMatchObject([{ name: "alpha" }]);
		expect(piece.projects[0].done).toBe(piece.projects[0].size);
		expect(JSON.stringify(at.neod.sent)).toContain(SAID);
	});

	it("tells neod every answer it takes over, also from now on and only facts", async () => {
		const at = setup();
		two(at);
		await ask(at, {
			do: "propose",
			items: [folder(ALPHA, { answer: "facts", older: false }), beta],
		});
		at.neod.listState = "confirmed";
		expect(await ask(at, { do: "check" })).toMatchObject({
			applied: 2,
			skipped: 0,
			unsent: 0,
		});
		const told = [...at.neod.answers.values()].map((a) => a.answer).sort();
		expect(told).toEqual(["facts", "yes"]);
		expect(projects(at.pc)).not.toContainEqual(
			expect.objectContaining({ pending: true }),
		);
	});

	it("gives neod only what the card shows before the click", async () => {
		const at = setup();
		at.pc.repo = { root: ALPHA, remote: "git@example.com:user/alpha.git" };
		await ask(at, { do: "propose", items: [{ ...ticked, notes: 3 }] });
		expect(at.neod.lists[0]).toEqual([
			{
				name: "alpha",
				label: "~/work/alpha",
				answer: "yes",
				older: true,
				sessions: 1,
				notes: 3,
			},
		]);
		const before = JSON.stringify(
			at.neod.sent.filter((s) => s.url.endsWith("/list")),
		);
		expect(before).not.toContain("example.com:user");
		expect(before).not.toContain(HOME);
	});

	it("counts notes only where they are imported, and says after the click which folders they are of", async () => {
		const at = setup();
		two(at);
		await ask(at, {
			do: "propose",
			items: [
				{ ...ticked, notes: 3 },
				{ ...beta, notes: 9 },
			],
		});
		expect(at.neod.lists[0]).toMatchObject([
			{ name: "alpha", notes: 3 },
			{ name: "beta", notes: 0 },
		]);
		expect(at.neod.took).toEqual([]);
		at.neod.listState = "confirmed";
		await ask(at, { do: "check" });
		expect(at.neod.took).toHaveLength(1);
	});

	it("sends a long conversation in parts that fit the time, beside one that cannot be read, and goes on", async () => {
		const at = setup();
		two(at);
		const rows = (n: number) =>
			Array.from(
				{ length: n },
				(_, i) =>
					`${JSON.stringify({ type: "user", uuid: `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, "0")}`, timestamp: new Date(at.pc.now - 1000).toISOString(), cwd: ALPHA, origin: { kind: "human" }, message: { role: "user", content: `line ${i} ${"word ".repeat(200)}` } })}\n`,
			).join("");
		write(at.pc, OLD, rows(3000), at.pc.now - 3_600_000);
		at.neod.onRows = () => {
			at.pc.now += 30_000;
		};
		await ask(at, { do: "propose", items: [ticked] });
		at.neod.listState = "confirmed";
		const first = await ask(at, { do: "import", skip: [] });
		const alpha = first.projects[0];
		expect(alpha.done).toBeGreaterThan(0);
		expect(alpha.done).toBeLessThan(alpha.size);
		expect(first.failed).toEqual([]);
		let done = alpha.done;
		for (let i = 0; i < 40 && done < alpha.size; i++) {
			const next = await ask(at, { do: "import", skip: [] });
			expect(next.projects[0].done).toBeGreaterThan(done);
			done = next.projects[0].done;
		}
		expect(done).toBe(alpha.size);
	});

	it("reads a request only from its own folder, and answers where it is not connected", async () => {
		const at = setup();
		write(at.pc, "/tmp/r.json", JSON.stringify({ do: "status" }));
		const session = claudeCode(at.pc, at.neod);
		await session.start();
		const { text } = await session.command("neo-tool", "/tmp/r.json");
		expect(text).not.toContain("neod-tool:");
		at.pc.root = ALPHA;
		write(at.pc, `${RUN}/typed.json`, JSON.stringify({ do: "status" }));
		const typed = claudeCode(at.pc, at.neod);
		await typed.start();
		// typed in a session somebody works in: nothing of a list is taken over there
		expect(
			(await typed.command("neo-tool", `${RUN}/typed.json`)).text,
		).not.toContain("neod-tool:");
		at.pc.root = RUN;
		const noAccess = { memory_url: OPTIONS.memory_url };
		expect(await ask(at, { do: "status" }, noAccess)).toMatchObject({
			ok: false,
			why: "not-connected",
		});
	});
});
