// What a command may show: nothing of a secret file, however it was reached, and nothing of a place without a Yes. Made-up
// files, commands and values only. VALUE marks what must not leave the computer, KEEP what must.

import type { MemoryRow } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	type Computer,
	claudeCode,
	computer,
	DIR,
	HOME,
	Neod,
	pass,
	ROOT,
	SESSION,
	START,
	write,
} from "./mod-memory-harness.js";

const CURRENT = `${DIR}/${SESSION}.jsonl`;

let serial = 0;
const row = (type: string, extra: object) => ({
	type,
	uuid: `cccccccc-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
	// written after the question was answered
	timestamp: new Date(START + 30_000 + serial).toISOString(),
	cwd: ROOT,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
const typed = (text: string) =>
	row("user", {
		origin: { kind: "human" },
		promptSource: "typed",
		message: { role: "user", content: text },
	});
const say = (part: object) =>
	row("assistant", {
		message: { id: `msg_${serial}`, role: "assistant", content: [part] },
	});
const answer = (text: string) => say({ type: "text", text });
const tool = (name: string, input: object, id = `t${serial}`) =>
	say({ type: "tool_use", id, name, input });
/** A shell command and what it printed. */
const ran = (command: string, printed: string) => {
	const id = `t${serial}`;
	return [
		tool("Bash", { command }, id),
		row("user", {
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: id, content: printed }],
			},
			toolUseResult: { stdout: printed, stderr: "" },
		}),
	];
};

/** A project answered Yes whose session holds these rows; what neod got of them. */
async function sent(
	rows: unknown[],
	change: (pc: Computer) => void = () => {},
): Promise<{ neod: Neod; got: MemoryRow[] }> {
	const pc = computer();
	// places of this computer, so that a path in quotes is one
	for (const top of ["/usr", "/bin", "/etc", "/proc", "/tmp", "/srv", "/opt"])
		write(pc, `${top}/here`, "");
	write(pc, CURRENT, rows.map((r) => `${JSON.stringify(r)}\n`).join(""), START);
	change(pc);
	pc.replies = ["Yes"];
	const neod = new Neod();
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	expect(neod.refused).toEqual([]);
	return { neod, got: neod.all() };
}

/** One command: the row neod got for it. */
async function one(
	command: string,
	printed = "OUTPUT",
	change?: (pc: Computer) => void,
) {
	const { neod, got } = await sent(ran(command, printed), change);
	expect(got).toHaveLength(1);
	return { neod, row: got[0] as MemoryRow };
}

const nameOnly = async (
	command: string,
	name: string,
	change?: (pc: Computer) => void,
) => {
	const { neod, row } = await one(command, "OUTPUT-VALUE", change);
	expect(row).toMatchObject({
		kind: "command",
		text: name,
		outputLeftOut: true,
	});
	expect(row.output).toBeUndefined();
	expect(neod.bytes()).not.toContain("VALUE");
};
const lineOnly = async (command: string) => {
	const { neod, row } = await one(command, "OUTPUT-VALUE");
	// the line is kept, with what its labels name taken out
	expect(row).toMatchObject({ kind: "command", outputLeftOut: true });
	expect(row.text.split(" ")[0]).toBe(command.split(" ")[0]);
	expect(neod.bytes()).not.toContain("VALUE");
};
const whole = async (command: string, change?: (pc: Computer) => void) => {
	const { row } = await one(command, "OUTPUT-KEEP", change);
	expect(row).toMatchObject({
		kind: "command",
		text: command.replaceAll(HOME, "~"),
		output: "OUTPUT-KEEP",
	});
};

const DIFF = [
	"diff --git a/.env b/.env",
	"--- a/.env",
	"+++ b/.env",
	"@@ -1,2 +1,2 @@",
	" INTERNAL_HOST=VALUE-1",
	"-ENCRYPTION_SALT=VALUE-2",
	"+SIGNING=VALUE-3",
	"diff --git a/src/a.ts b/src/a.ts",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -1 +1 @@",
	"-KEEP_OLD",
	"+KEEP_NEW",
].join("\n");

describe("what a secret file holds, shown by a command that does not name it", () => {
	for (const [command, printed] of [
		["git diff", DIFF],
		["git show", `commit 3f2a9c1\n\n    KEEP_MESSAGE\n\n${DIFF}`],
		["git log -p", DIFF],
		["git stash show -p", DIFF],
		[
			"diff -r old new",
			"diff -r old/.env new/.env\n1c1\n< A=VALUE\n---\n> A=VALUE",
		],
		["git grep SMTP", ".env:SMTP_HOST=VALUE\nsrc/a.ts:KEEP_CODE"],
		[
			"./scripts/search.sh SMTP",
			"./.env:3:SMTP_HOST=VALUE\n./src/a.ts:4:KEEP_CODE",
		],
		["make search", ".env\n3:SMTP_HOST=VALUE\n\nsrc/a.ts\n4:KEEP_CODE"],
	] as const)
		it(command, async () => {
			const { neod, row } = await one(command, printed);
			expect(row.output).toContain("[secret removed: secret file]");
			for (const kept of printed.match(/KEEP\w*/g) ?? [])
				expect(row.output).toContain(kept);
			expect(neod.bytes()).not.toContain("VALUE");
		});

	it("in a message and an answer", async () => {
		const { neod, got } = await sent([
			typed(`KEEP_ASK\n${DIFF}`),
			answer(`KEEP_SAY\n\n\`\`\`diff\n${DIFF}\n\`\`\``),
		]);
		expect(got.map((r) => r.text.split("\n")[0])).toEqual([
			"KEEP_ASK",
			"KEEP_SAY",
		]);
		expect(neod.bytes()).not.toContain("VALUE");
	});
});

describe("a command that names a secret file and does more than read it sends its program's name", () => {
	for (const [command, name] of [
		["sed -i 's/^SMTP_HOST=.*/SMTP_HOST=VALUE/' .env", "sed"],
		[`python3 -c 'open(".env","w").write("SMTP_HOST=VALUE")'`, "python3"],
		["echo VALUE | tee -a .env.production", "echo"],
		["echo 'SMTP_HOST=VALUE' >> .env", "echo"],
		["cat > app/.env <<EOF\nSMTP_HOST=VALUE\nEOF", "cat"],
		["set -a && . ./.env && run --smtp VALUE", "set"],
		["source .env; curl -d VALUE localhost", "source"],
		["cat .env | base64", "cat"],
		["docker exec app sh -c 'cat /run/secrets/VALUE'", "docker"],
	] as const)
		it(command, () => nameOnly(command, name));

	it("a pure read sends the file's name, and not the line of a search in it", async () => {
		const { neod, got } = await sent([
			...ran("cat .env", "A=VALUE"),
			...ran("grep -n SMTP_HOST=VALUE .env", "1:SMTP_HOST=VALUE"),
			tool("Grep", { pattern: "VALUE", path: `${ROOT}/.env` }),
		]);
		expect(got.map((r) => [r.kind, r.text, r.file, r.output])).toEqual([
			["read", "", ".env", undefined],
			["read", "", ".env", undefined],
			["read", "", `~/work/garden-planner/.env`, undefined],
		]);
		expect(neod.bytes()).not.toContain("VALUE");
	});
});

describe("where a path leads counts as much as how it is written", () => {
	const link = (pc: Computer) => {
		write(pc, `${ROOT}/.env`, "A=VALUE");
		pc.links.set(`${ROOT}/config.local`, `${ROOT}/.env`);
	};

	it("an edit through a link to a secret file is not sent", async () => {
		const { neod, got } = await sent(
			[
				tool("Edit", {
					file_path: `${ROOT}/config.local`,
					old_string: "A=VALUE-1",
					new_string: "A=VALUE-2",
				}),
				tool("Write", {
					file_path: "config.local",
					content: "A=VALUE",
				}),
			],
			link,
		);
		expect(got).toEqual([]);
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("a read or search through it names the link only", async () => {
		const { neod, got } = await sent(
			[
				...ran("grep -n VALUE config.local", "1:A=VALUE"),
				tool("Grep", { pattern: "VALUE", path: "config.local" }),
			],
			link,
		);
		expect(got.map((r) => [r.kind, r.text, r.file])).toEqual([
			["read", "", "config.local"],
			["read", "", "config.local"],
		]);
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("a command on it sends the program's name", () =>
		nameOnly("base64 config.local", "base64", link));

	it("also after a change of folder", () =>
		nameOnly("cd deploy && base64 local", "base64", (pc) => {
			link(pc);
			pc.links.set(`${ROOT}/deploy/local`, `${ROOT}/.env`);
		}));
});

describe("commands that print the environment or a filled-in configuration send no output", () => {
	for (const command of [
		"env",
		"env | sort",
		"printenv SMTP_HOST",
		"set",
		"export -p",
		"declare -x",
		"compgen -e",
		"docker compose config",
		"docker compose --profile x convert",
		"docker inspect app",
		"docker service inspect app",
		"systemctl show-environment",
		"systemctl show app.service -p Environment",
		"systemctl cat app",
		"kubectl get secret app -o yaml",
		"kubectl get configmap app -o yaml",
		"kubectl get pod app -o jsonpath='{.spec}'",
		"kubectl kustomize deploy",
		"kustomize build deploy",
		"helm template app",
		"helm get values app",
		"terraform output -json",
		"terraform show",
		"pulumi config --show-secrets",
		"heroku config",
		"vercel env ls",
		"netlify env:list",
		"doppler secrets",
		"sops -d deploy.enc.yaml",
		"ansible-vault view group_vars/all",
		"gpg --decrypt a.gpg",
		"age -d -i key a.age",
		"git config --list",
		"npm config list",
		"aws secretsmanager get-secret-value --secret-id app",
		"aws ssm get-parameter --name app",
		"aws sts get-session-token",
		"gcloud secrets versions access latest --secret=app",
		"az keyvault secret show --name app",
		"secret-tool lookup service app",
		"wg showconf wg0",
		"wg genkey",
		"openssl rand -base64 32",
		"ps eww",
		"watch -n1 env",
		`node -e 'console.log(process.env)'`,
		`python3 -c 'import os; print(os.environ)'`,
		`php -r 'print_r($_ENV);'`,
		`ruby -e 'puts ENV.to_h'`,
	])
		it(command, () => lineOnly(command));

	for (const command of [
		"git status",
		"docker compose up -d",
		"kubectl get pods -o wide",
		"systemctl status app",
		"git config user.name",
		`node -e 'console.log(1)'`,
		"ps aux",
		"npm run env-check",
	])
		it(`not: ${command}`, () => whole(command));
});

describe("outside is everything that is not under a folder with a Yes", () => {
	for (const [command, name] of [
		["git -C /srv/clientx log -p", "git"],
		["ls /mnt/data/clientx", "ls"],
		["head /opt/clientx/notes", "head"],
		["ls /workspace/clientx", "ls"],
		["ls /Volumes/clientx", "ls"],
		["ls /Users/Shared/clientx", "ls"],
		['ls "/srv/client x"', "ls"],
		["make -C /srv/clientx", "make"],
		["npm --prefix /srv/clientx test", "npm"],
		["git --git-dir=/srv/clientx/.git log", "git"],
		["tar -C/srv/clientx -c .", "tar"],
		["pushd /opt/clientx && ls", "ls"],
		["cd /var/lib/clientx && ls", "ls"],
		["cd .. && ls", "ls"],
		["ls ../other-project", "ls"],
		["ls ~/work/other-project", "ls"],
		["cat /run/clientx/state | sort", "cat"],
		["ls /proc/self/root/srv/clientx", "ls"],
	] as const)
		it(command, () => nameOnly(command, name));

	it("a folder added to the session: its files by name, its commands by the program", async () => {
		const { neod, got } = await sent([
			tool("Edit", {
				file_path: "/srv/added/VALUE-folder/a.ts",
				old_string: "VALUE",
				new_string: "VALUE",
			}),
			...ran("cat /srv/added/notes.txt | sort", "VALUE"),
		]);
		expect(got.map((r) => [r.kind, r.text, r.output])).toEqual([
			["change", "a.ts", undefined],
			["command", "cat", undefined],
		]);
		expect(neod.bytes()).not.toContain("VALUE");
	});

	for (const command of [
		"ls /usr/share/doc",
		"/usr/bin/env node a.js",
		"/bin/ls .",
		"cat /proc/meminfo | awk 1",
		"ls /sys/class/net",
		"make build > /dev/null && ls",
		"ls /tmp/build",
		"mktemp -p /var/tmp",
		"ls /private/tmp/x",
		"ls /usr/local/share",
		// places that are no places of this computer: patterns and addresses in quotes
		`awk '/error/ {print}' log.txt`,
		`sed -n '/start/,/end/p' log.txt | uniq -c | awk 1`,
		`curl -s localhost:3000 -d "path=/api/users"`,
		"ls src",
		"cd src && make",
	])
		it(`line and output: ${command}`, () => whole(command));

	it("line and output: the system's temporary folder", () =>
		whole("ls /var/folders/ab/T/build", (pc) => {
			pc.env.TMPDIR = "/var/folders/ab/T/";
		}));

	for (const command of ["wc -l /etc/hosts", "ls /etc/nginx/sites-enabled"])
		it(`the line without output: ${command}`, () => lineOnly(command));

	it("a repository in the temporary folder is outside", () =>
		nameOnly("cat /tmp/checkout/src/a.ts | sort", "cat", (pc) => {
			write(pc, "/tmp/checkout/.git/HEAD", "ref: x");
		}));

	it("a link in the temporary folder is judged where it leads", () =>
		nameOnly("cat /tmp/x/data | sort", "cat", (pc) => {
			pc.links.set("/tmp/x/data", "/srv/clientx/data");
		}));
});
