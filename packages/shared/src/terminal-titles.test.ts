import { describe, expect, it } from "vitest";
import { sessionTitles, type TitledSession } from "./terminal-titles.js";

const LABELS: Record<string, string> = {
	host: "This host",
	"claude-code": "claude-code",
	"dev-box": "dev-box",
	homeassistant: "homeassistant",
};
const labelOf = (target: string) => LABELS[target];

let age = 0;
const s = (id: string, over: Partial<TitledSession> = {}): TitledSession => ({
	id,
	name: `Session ${id.slice(0, 4)}`,
	target: "claude-code",
	cwd: "/home/user",
	paneCommand: "bash",
	createdAt: ++age,
	state: "running",
	named: false,
	...over,
});

const titles = (sessions: TitledSession[], shown?: string[]) =>
	sessionTitles(sessions, labelOf, shown);

describe("sessionTitles", () => {
	it("calls a session where only a shell waits by its machine", () => {
		for (const paneCommand of ["bash", "-zsh", "sh", "fish", "dash", null])
			expect(
				titles([s("aaaaaaaaaa", { paneCommand })]).get("aaaaaaaaaa"),
			).toEqual({ name: "claude-code", full: "claude-code" });
	});

	it("says program and repo, or folder, and keeps the machine as the subtitle", () => {
		const all = titles([
			s("aaaaaaaaaa", {
				paneCommand: "claude",
				cwd: "/home/user/git/neo-os/apps",
				repo: "neo-os",
			}),
			s("bbbbbbbbbb", {
				paneCommand: "npm",
				cwd: "/home/user/SpotifyDL",
			}),
			s("cccccccccc", { paneCommand: "htop", cwd: "/" }),
		]);
		expect(all.get("aaaaaaaaaa")).toEqual({
			name: "claude · neo-os",
			subtitle: "claude-code",
			full: "claude · neo-os",
		});
		expect(all.get("bbbbbbbbbb")?.name).toBe("npm · SpotifyDL");
		expect(all.get("cccccccccc")?.name).toBe("htop · /");
	});

	it("knows no program where neod has no folder (a shell it keeps itself, a container)", () => {
		expect(
			titles([s("aaaaaaaaaa", { paneCommand: "ssh", cwd: "" })]).get(
				"aaaaaaaaaa",
			)?.name,
		).toBe("claude-code");
	});

	it("keeps a name the owner gave", () => {
		expect(
			titles([
				s("aaaaaaaaaa", { name: "deploy", named: true, paneCommand: "npm" }),
			]).get("aaaaaaaaaa"),
		).toEqual({ name: "deploy", full: "deploy" });
	});

	it("keeps the owner's name even when it looks like an automatic one", () => {
		expect(
			titles([s("aaaaaaaaaa", { name: "claude-code", named: true })]).get(
				"aaaaaaaaaa",
			)?.name,
		).toBe("claude-code");
	});

	it("judges a session from before the flag by its name", () => {
		const old = (id: string, name: string, number: number) =>
			s(id, {
				name,
				number,
				named: undefined,
				paneCommand: "vim",
				repo: "site",
			});
		const all = titles([
			old("aaaaaaaaaa", "Session aaaa", 1),
			old("bbbbbbbbbb", "claude-code", 2),
			old("cccccccccc", "claude-code 2", 3),
			old("dddddddddd", "build box", 4),
			old("eeeeeeeeee", "claude-code two", 5),
		]);
		expect(all.get("aaaaaaaaaa")?.name).toBe("vim · site");
		expect(all.get("bbbbbbbbbb")?.name).toBe("vim · site 2");
		expect(all.get("cccccccccc")?.name).toBe("vim · site 3");
		expect(all.get("dddddddddd")?.name).toBe("build box");
		expect(all.get("eeeeeeeeee")?.name).toBe("claude-code two");
	});

	it("keeps the stored name while the machine's label is not known", () => {
		expect(
			sessionTitles(
				[s("aaaaaaaaaa", { target: "srv-0a1b2c3d", name: "web-02" })],
				() => undefined,
			).get("aaaaaaaaaa")?.name,
		).toBe("web-02");
	});

	it("gives a waiting shell its own number, from the second on", () => {
		const all = titles([
			s("aaaaaaaaaa", { number: 1 }),
			s("bbbbbbbbbb", { number: 3 }),
		]);
		expect(all.get("aaaaaaaaaa")?.name).toBe("claude-code");
		expect(all.get("bbbbbbbbbb")?.name).toBe("claude-code 3");
	});

	// the owner tells tabs, questions and pushes apart by these names
	it("never moves a name to another session", () => {
		const b = s("bbbbbbbbbb", { number: 2, createdAt: 2 });
		const a = (over: Partial<TitledSession>) =>
			s("aaaaaaaaaa", { number: 1, createdAt: 1, ...over });
		for (const [first, name] of [
			[a({}), "claude-code"],
			[a({ state: "ended" }), "claude-code"],
			[a({ paneCommand: "npm" }), "npm · user"],
			[a({}), "claude-code"],
		] as const) {
			const all = titles([first, b]);
			expect(all.get("aaaaaaaaaa")?.name).toBe(name);
			expect(all.get("bbbbbbbbbb")?.name).toBe("claude-code 2");
		}
	});

	it("steps a shell over the owner's name without taking another shell's number", () => {
		const all = titles([
			s("aaaaaaaaaa", { number: 1 }),
			s("bbbbbbbbbb", { number: 2 }),
			s("cccccccccc", { number: 3, name: "claude-code", named: true }),
		]);
		expect([...all.values()].map((t) => t.name)).toEqual([
			"claude-code 3",
			"claude-code 2",
			"claude-code",
		]);
	});

	// as docs/terminal.md says it: the two must be told apart, whichever of them started the program first
	it("shows the higher number once two sessions run the same, also if it had the plain title alone", () => {
		const claude = { paneCommand: "claude", repo: "neo-os" };
		const b = s("bbbbbbbbbb", { number: 2, createdAt: 2, ...claude });
		const a = s("aaaaaaaaaa", { number: 1, createdAt: 1 });
		expect(titles([a, b]).get("bbbbbbbbbb")?.name).toBe("claude · neo-os");
		const all = titles([{ ...a, ...claude }, b]);
		expect(all.get("aaaaaaaaaa")?.name).toBe("claude · neo-os");
		expect(all.get("bbbbbbbbbb")?.name).toBe("claude · neo-os 2");
	});

	it("says a program's number only beside the same title on the same machine", () => {
		const npm = (id: string, number: number, over = {}) =>
			s(id, { number, paneCommand: "npm", repo: "site", ...over });
		expect(titles([npm("aaaaaaaaaa", 3)]).get("aaaaaaaaaa")?.name).toBe(
			"npm · site",
		);
		const all = titles([
			npm("aaaaaaaaaa", 1),
			npm("bbbbbbbbbb", 3),
			npm("cccccccccc", 4, { target: "dev-box" }),
		]);
		expect([...all.values()].map((t) => t.name)).toEqual([
			"npm · site",
			"npm · site 3",
			"npm · site",
		]);
	});

	// a number is free again once its session has ended
	it("tells a new session from an ended one that had its number, without renaming the older", () => {
		const all = titles([
			s("aaaaaaaaaa", { number: 1, state: "ended" }),
			s("bbbbbbbbbb", { number: 1 }),
			s("cccccccccc", { number: 2 }),
		]);
		expect([...all.values()].map((t) => t.full)).toEqual([
			"claude-code",
			"claude-code 3",
			"claude-code 2",
		]);
	});

	it("leaves the plain name to the owner's session", () => {
		const all = titles([
			s("aaaaaaaaaa", { number: 1 }),
			s("bbbbbbbbbb", { number: 2, name: "claude-code", named: true }),
			s("cccccccccc", { number: 3, name: "claude-code 4", named: true }),
			s("dddddddddd", { number: 4 }),
		]);
		expect(all.get("bbbbbbbbbb")?.full).toBe("claude-code");
		expect(all.get("aaaaaaaaaa")?.full).toBe("claude-code 2");
		expect(all.get("cccccccccc")?.name).toBe("claude-code 4");
		expect(all.get("dddddddddd")?.name).toBe("claude-code 5");
	});

	it("adds the machine to two titles alike among those shown, and only to those", () => {
		const sessions = [
			s("aaaaaaaaaa", { paneCommand: "claude", repo: "neo-os" }),
			s("bbbbbbbbbb", {
				target: "dev-box",
				paneCommand: "claude",
				repo: "neo-os",
			}),
		];
		const both = titles(sessions);
		expect(both.get("aaaaaaaaaa")).toEqual({
			name: "claude · neo-os",
			subtitle: "claude-code",
			full: "claude · neo-os · claude-code",
		});
		expect(both.get("bbbbbbbbbb")?.full).toBe("claude · neo-os · dev-box");
		expect(titles(sessions, ["aaaaaaaaaa"]).get("aaaaaaaaaa")?.full).toBe(
			"claude · neo-os",
		);
	});

	it("tells apart owner names that are alike", () => {
		const all = titles([
			s("aaaaaaaaaa", { name: "build", named: true }),
			s("bbbbbbbbbb", { name: "build", named: true, target: "dev-box" }),
			s("cccccccccc", { name: "build", named: true, target: "dev-box" }),
		]);
		expect([...all.values()].map((t) => t.full)).toEqual([
			"build · claude-code",
			"build · dev-box",
			"build · dev-box 2",
		]);
	});

	it("cleans and cuts what a machine says", () => {
		const title = titles([
			s("aaaaaaaaaa", {
				paneCommand: `x\u001b[2J\u202e${"p".repeat(100)}`,
				cwd: `/home/user/${"f".repeat(100)}`,
			}),
		]).get("aaaaaaaaaa");
		expect(title?.name).toBe(`x[2J${"p".repeat(28)} · ${"f".repeat(40)}`);
	});
});
