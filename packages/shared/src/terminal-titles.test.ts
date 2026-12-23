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
		const old = (id: string, name: string) =>
			s(id, { name, named: undefined, paneCommand: "vim", repo: "site" });
		const all = titles([
			old("aaaaaaaaaa", "Session aaaa"),
			old("bbbbbbbbbb", "claude-code"),
			old("cccccccccc", "claude-code 2"),
			old("dddddddddd", "build box"),
			old("eeeeeeeeee", "claude-code two"),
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

	it("numbers shells that are alike, the oldest running one first", () => {
		const all = titles([
			s("aaaaaaaaaa", { state: "ended", createdAt: 1 }),
			s("bbbbbbbbbb", { createdAt: 3 }),
			s("cccccccccc", { createdAt: 2 }),
			s("dddddddddd", { name: "claude-code 2", named: true }),
		]);
		expect(all.get("cccccccccc")?.name).toBe("claude-code");
		// "claude-code 2" is the owner's
		expect(all.get("bbbbbbbbbb")?.name).toBe("claude-code 3");
		expect(all.get("aaaaaaaaaa")?.name).toBe("claude-code 4");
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
