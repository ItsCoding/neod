// The cases of one group: each is run, timed and said in one line. A case that needs another one that did not pass is not run, and says so:
// nothing here counts as passed that did not run.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HERE, limit, TimeLimit, WORK } from "./vm.mjs";

const LOGS = join(WORK, "logs");
mkdirSync(LOGS, { recursive: true });
/** For progress.mjs: the case that is on. */
const STATE = join(WORK, "case.json");
/** What a case may take when it does not say so. */
const LIMIT_S = 10 * 60;

/** Recovery keys are test values, but a log should not look as if it held one. */
const redact = (text) =>
	text.replace(/[A-Z2-7]{7}(-[A-Z2-7]{7}){7}/g, "(recovery key)");

export class Group {
	constructor(name) {
		this.name = name;
		this.results = [];
		this.vms = [];
		this.panels = [];
		this.progress = spawn(
			process.execPath,
			[join(HERE, "progress.mjs"), STATE],
			{ stdio: ["ignore", "inherit", "inherit"] },
		);
	}

	/** Which case is on, and the guests there are; called again when a case makes one. */
	tell() {
		const vms = this.vms.map((vm) => ({
			name: vm.name,
			port: vm.port,
			console: vm.console,
		}));
		writeFileSync(STATE, JSON.stringify({ ...this.now, vms }));
	}

	note(text) {
		const line = `    ${redact(String(text)).replaceAll("\n", "\n    ")}`;
		console.log(line);
		appendFileSync(join(LOGS, `${this.name}.log`), `${line}\n`);
	}

	/** `needs`: ids of cases that have to have passed. `limitS`: how long it may take; one that takes longer has failed, and ends the group. */
	async case(id, title, run, { needs = [], limitS = LIMIT_S } = {}) {
		if (this.late)
			return this.done(id, title, "NOT RUN", 0, `${this.late} took too long`);
		const missing = needs.filter(
			(n) => this.results.find((r) => r.id === n)?.state !== "PASS",
		);
		if (missing.length > 0)
			return this.done(id, title, "NOT RUN", 0, `needs ${missing.join(", ")}`);
		console.log(`::group::${id} ${title}`);
		const from = Date.now();
		let state = "PASS";
		let why = "";
		this.now = { id, from, limitS };
		this.tell();
		limit(from + limitS * 1000);
		let timer;
		try {
			// what waits in the browser is ended here, what waits for a guest in vm.mjs
			await Promise.race([
				run(),
				new Promise((_, fail) => {
					timer = setTimeout(
						() => fail(new TimeLimit(`not done after ${limitS} s`)),
						limitS * 1000,
					);
				}),
			]);
		} catch (error) {
			if (Date.now() - from >= limitS * 1000) this.late = id;
			// the evidence has its own time
			limit(Number.POSITIVE_INFINITY);
			state = "FAIL";
			why = redact(error.stack ?? String(error)).slice(0, 6000);
			this.note(why);
			await this.evidence(id);
		} finally {
			clearTimeout(timer);
			limit(Number.POSITIVE_INFINITY);
		}
		console.log("::endgroup::");
		this.done(id, title, state, Date.now() - from, why.split("\n")[0]);
	}

	done(id, title, state, ms, why) {
		this.results.push({
			id,
			title,
			state,
			seconds: Math.round(ms / 1000),
			why,
		});
		console.log(
			`CASE ${state} ${id} ${title} (${Math.round(ms / 1000)} s)${why ? `: ${why}` : ""}`,
		);
	}

	/** What the guests can still say about a case that failed. */
	async evidence(id) {
		for (const panel of this.panels)
			await panel.picture(join(LOGS, `${this.name}-${id}.png`));
		for (const vm of this.vms) {
			let text = `console:\n${vm.consoleEnd(120)}\n`;
			if (vm.running()) {
				const r = vm.try(
					`journalctl -b --no-pager -o short-precise -p info -n 600 2>&1 | grep -v ' sshd\\| sudo\\|pam_unix' || true
echo; tail -c 3000 /run/proof-progress.log 2>/dev/null || true; journalctl -b -1 --no-pager -n 80 -o short-precise 2>&1 || true; virsh list --all; systemctl --failed --no-legend; systemctl list-jobs --no-legend
echo; journalctl -b --no-pager -o short-precise -u neo -u docker -n 4000 2>&1 | grep -v 'incoming request\\|request completed' | tail -n 80 | cut -c1-400
timeout 20 docker ps -a --no-trunc --format '{{.ID}} {{.Names}} {{.Status}} {{.CreatedAt}} {{.Mounts}}'; timeout 20 docker volume ls
sqlite3 -readonly /var/lib/neo/neo.db "select kind, state, target, message, time(created_at / 1000, 'unixepoch'), time(updated_at / 1000, 'unixepoch') from job order by created_at desc limit 8" 2>&1 | cut -c1-600`,
					{ timeoutS: 60 },
				);
				text += `journal:\n${r.out}${r.err}`;
			}
			writeFileSync(
				join(LOGS, `${this.name}-${id}-${vm.name}.log`),
				redact(text),
			);
		}
	}

	async finish() {
		this.progress.kill();
		const count = (state) =>
			this.results.filter((r) => r.state === state).length;
		const lines = [
			`## ${this.name}: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("NOT RUN")} not run`,
			"",
			"| Case | | Result | s | |",
			"|---|---|---|---|---|",
			...this.results.map(
				(r) =>
					`| ${r.id} | ${r.title} | ${r.state} | ${r.seconds} | ${r.why.replaceAll("|", "\\|").slice(0, 300)} |`,
			),
			"",
		].join("\n");
		console.log(lines);
		writeFileSync(join(LOGS, `${this.name}-result.md`), lines);
		if (process.env.GITHUB_STEP_SUMMARY)
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines);
		for (const panel of this.panels) await panel.close().catch(() => {});
		for (const vm of this.vms) if (vm.running()) vm.cutPower();
		if (this.results.some((r) => r.state !== "PASS")) process.exitCode = 1;
	}
}
