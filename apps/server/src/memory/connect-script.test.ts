import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectRequest } from "@neo/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	connectScript,
	expiredScript,
	installScript,
} from "./connect-script.js";

// The script of "Add a computer", run by the shells it has to work in, with a `claude` that only writes down what it was
// asked and a neod on 127.0.0.1.

const CODE = "ABCDEFGHJKMNPQRSTUVWXYZ234";
const TOKEN = "neo_abcdefghijklmnopqrstuvwxyz234567";
const SHELLS = ["dash", "bash"].filter((shell) =>
	["/bin", "/usr/bin"].some((dir) => existsSync(join(dir, shell))),
);

/** Every program the script may start, so each one's arguments are written down. */
const TOOLS = [
	"curl",
	"sed",
	"tr",
	"head",
	"tail",
	"cut",
	"uname",
	"ls",
	"printf",
	"cat",
	"grep",
	"od",
	"mkdir",
	"rm",
];

const FAKE_CLAUDE = `#!/bin/sh
f="$FAKE"
printf 'claude %s\\n' "$*" >>"$f/argv"
/usr/bin/env >>"$f/env"
case "$1 $2 $3" in
"--version  ") /bin/cat "$f/version"; exit 0;;
"plugin marketplace "*) what=marketplace-$3;;
*) what=$2;;
esac
[ "$what" = configure ] && /bin/cat >"$f/stdin"
if [ "$what" = marketplace-remove ]; then /bin/rm -f "$f/fail-once-marketplace-add"; fi
for file in "$f/fail-$what" "$f/fail-once-$what"; do
	if [ -f "$file" ]; then /bin/cat "$file"; exit 1; fi
done
echo "done: $what"
`;

let root: string;
let server: Server;
let base: string;
const requests: { url: string; headers: string; body: string }[] = [];
let reply: { status: number; body: unknown };
let served = "";

const answer = (request: IncomingMessage, response: ServerResponse) => {
	let body = "";
	request.on("data", (chunk) => {
		body += chunk;
	});
	request.on("end", () => {
		requests.push({
			url: request.url ?? "",
			headers: JSON.stringify(request.headers),
			body,
		});
		if (request.url?.startsWith("/memory/connect/")) {
			response.writeHead(200, { "content-type": "text/plain" });
			return response.end(served);
		}
		response.writeHead(reply.status, { "content-type": "application/json" });
		response.end(JSON.stringify(reply.body));
	});
};

const listen = (s: Server) =>
	new Promise<number>((done) =>
		s.listen(0, "127.0.0.1", () => done((s.address() as AddressInfo).port)),
	);

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "neo-memory-connect-"));
	server = createServer(answer);
	base = `http://127.0.0.1:${await listen(server)}`;
});
afterAll(() => {
	server.close();
	rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
	requests.length = 0;
});

interface Pc {
	home: string;
	fake: string;
	env: Record<string, string>;
}

let made = 0;
function computer(options: { claude?: boolean; version?: string } = {}): Pc {
	const dir = join(root, `pc${++made}`);
	const home = join(dir, "home");
	const fake = join(dir, "fake");
	const bin = join(dir, "bin");
	for (const path of [home, fake, bin, join(dir, "tmp")])
		mkdirSync(path, { recursive: true });
	for (const tool of TOOLS) {
		const real = ["/usr/bin", "/bin"]
			.map((at) => join(at, tool))
			.find((path) => existsSync(path));
		if (!real) continue;
		writeFileSync(
			join(bin, tool),
			`#!/bin/sh\nprintf '%s %s\\n' ${tool} "$*" >>"$FAKE/argv"\nexec ${real} "$@"\n`,
		);
		chmodSync(join(bin, tool), 0o755);
	}
	if (options.claude !== false) {
		writeFileSync(join(bin, "claude"), FAKE_CLAUDE);
		chmodSync(join(bin, "claude"), 0o755);
	}
	writeFileSync(
		join(fake, "version"),
		`${options.version ?? "2.1.357"} (Claude Code)\n`,
	);
	return {
		home,
		fake,
		env: {
			PATH: bin,
			HOME: home,
			FAKE: fake,
			TMPDIR: join(dir, "tmp"),
		},
	};
}

const read = (pc: Pc, name: string) =>
	existsSync(join(pc.fake, name))
		? readFileSync(join(pc.fake, name), "utf8")
		: "";
/** What `claude` was asked, without the version. */
const claudeCalls = (pc: Pc) =>
	read(pc, "argv")
		.split("\n")
		.filter((line) => line.startsWith("claude ") && !line.endsWith("--version"))
		.map((line) => line.slice("claude ".length));

function run(
	pc: Pc,
	shell: string,
	script: string,
	args: string[] = [],
): Promise<{ code: number | null; out: string }> {
	return new Promise((done, fail) => {
		const child = spawn(shell, args, {
			// the shell is found by the test's own PATH; the script sees only the computer's
			env: pc.env,
			cwd: pc.home,
		});
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			out += chunk;
		});
		child.on("error", fail);
		child.on("close", (code) => done({ code, out }));
		child.stdin.end(script);
	});
}

const shellPath = (shell: string) =>
	["/bin", "/usr/bin"]
		.map((dir) => join(dir, shell))
		.find((path) => existsSync(path)) as string;

const script = (origin = base) => connectScript({ origin, code: CODE });

const ok = () => {
	reply = { status: 200, body: { device: "d", token: TOKEN } };
};

/** Every file below a folder, with its text. */
function everything(dir: string): [string, string][] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return [path, readFileSync(path, "utf8")];
		});
}

describe("the script that installs the neod command", () => {
	const sums = Object.fromEntries(
		["linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"].map(
			(name) => [`neod-${name}`, "a".repeat(64)],
		),
	);

	it.each(SHELLS)(
		"leaves no half-loaded file behind where it is stopped (%s)",
		async (shell) => {
			const pc = computer();
			// a download that is under way when the script is stopped
			writeFileSync(
				join(pc.env.PATH as string, "curl"),
				`#!/bin/sh
while [ "$1" != -o ]; do shift; done
echo half >"$2"
kill -TERM $PPID
`,
			);
			const { code } = await run(
				pc,
				shellPath(shell),
				installScript({ origin: base, sums }),
			);
			expect(code).not.toBe(0);
			expect(readdirSync(join(pc.home, ".local/bin"))).toEqual([]);
		},
	);
});

describe("the script itself", () => {
	it("is plain sh with no certificate exception, no sudo and one call at the end", () => {
		for (const text of [script(), expiredScript()]) {
			expect(text).not.toMatch(/\bsudo\b/);
			expect(text).not.toMatch(/--insecure|\s-[a-zA-Z]*k\b/);
			expect(text.startsWith("#!/bin/sh\n")).toBe(true);
			expect(text.endsWith("\n}\nneod_connect\n")).toBe(true);
			// outside the one function there are comments only
			const before = text.slice(0, text.indexOf("\nneod_connect() {\n"));
			expect(
				before.split("\n").filter((line) => line && !line.startsWith("#")),
			).toEqual([]);
			for (const shell of SHELLS)
				execFileSync(shellPath(shell), ["-n"], { input: text });
		}
	});

	it("refuses an address or a code that is more than one", () => {
		for (const origin of [
			"https://a'; reboot; '",
			"https://a b",
			"file:///etc",
			"https://neo.example.com/x",
		])
			expect(() => connectScript({ origin, code: CODE })).toThrow();
		for (const code of ["", "a b", "A'B", "$(x)", "A".repeat(200)])
			expect(() => connectScript({ origin: base, code })).toThrow();
	});
});

describe.each(SHELLS)("connecting a computer, with %s", (shell) => {
	const sh = shellPath(shell);

	it("installs the plugin from neod, gets a token and hands it to Claude Code", async () => {
		ok();
		const pc = computer();
		const result = await run(pc, sh, script());
		expect(result.out).toContain("Done.");
		expect(result.code).toBe(0);
		expect(claudeCalls(pc)).toEqual([
			`plugin marketplace add ${base}/memory/plugin/marketplace.json --scope user`,
			"plugin marketplace update neo-os",
			"plugin install neo@neo-os --scope user",
			"plugin update neo@neo-os --scope user",
			"plugin enable neo@neo-os --scope user",
			"plugin configure neo@neo-os --values-stdin",
		]);
		expect(requests.map((r) => r.url)).toEqual(["/api/memory/device/connect"]);
		const sent = ConnectRequest.parse(JSON.parse(requests[0]?.body ?? ""));
		expect(sent.code).toBe(CODE);
		expect(["linux", "darwin"]).toContain(sent.platform);
		expect(JSON.parse(read(pc, "stdin"))).toEqual({
			memory_url: base,
			memory_token: TOKEN,
		});
		expect(result.out).toContain("claude plugin marketplace remove neo-os");
		expect(result.out).toContain(
			"claude plugin marketplace update neo-os && claude plugin update neo@neo-os",
		);
		// Claude Code is kept from calling anyone but neod for this
		expect(read(pc, "env")).toContain(
			"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		);
	});

	it("never shows the token: no argument, no environment, no output, no file of its own", async () => {
		ok();
		const pc = computer();
		// names the script uses must not pass the token on where they are already exported
		Object.assign(pc.env, { token: "x", reply: "x", out: "x" });
		const result = await run(pc, sh, script());
		expect(result.code).toBe(0);
		expect(result.out).not.toContain(TOKEN);
		expect(read(pc, "argv")).not.toContain(TOKEN);
		expect(read(pc, "argv")).toContain("curl ");
		// `printf` is the shell's own: as a program its arguments would be in the process list
		expect(read(pc, "argv")).not.toMatch(/^printf /m);
		expect(read(pc, "env")).not.toContain(TOKEN);
		for (const [path, text] of everything(join(pc.home, "..")))
			if (path !== join(pc.fake, "stdin"))
				expect(text, path).not.toContain(TOKEN);
		// the one file it writes is the installation's id, which holds no token
		expect(everything(pc.home).map(([path]) => path)).toEqual([
			join(pc.home, ".config/neo/installation"),
		]);
		expect(everything(pc.env.TMPDIR as string)).toEqual([]);
	});

	it("keeps a random id of the installation, sends it and never shows it", async () => {
		ok();
		const pc = computer();
		const first = await run(pc, sh, script());
		const file = join(pc.home, ".config/neo/installation");
		const id = readFileSync(file, "utf8");
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		// a second time: the same one
		const second = await run(pc, sh, script());
		expect(readFileSync(file, "utf8")).toBe(id);
		expect(
			requests.map(
				(r) => ConnectRequest.parse(JSON.parse(r.body)).installation,
			),
		).toEqual([id, id]);
		for (const text of [first.out, second.out, read(pc, "argv")])
			expect(text).not.toContain(id);
		expect(read(pc, "env")).not.toContain(id);
		// another computer has another
		const other = computer();
		await run(other, sh, script());
		expect(
			readFileSync(join(other.home, ".config/neo/installation"), "utf8"),
		).not.toBe(id);
	});

	it("connects also where the id cannot be kept", async () => {
		ok();
		const pc = computer();
		writeFileSync(join(pc.home, ".config"), "a file where a folder would be");
		const result = await run(pc, sh, script());
		expect(result.code).toBe(0);
		expect(
			ConnectRequest.parse(JSON.parse(requests[0]?.body ?? "")),
		).not.toHaveProperty("installation");
		expect(result.out).not.toContain(".config");
	});

	it("does nothing when only a part of it arrived", async () => {
		ok();
		const text = script();
		const cuts = [...text.matchAll(/\n/g)].map((m) => m.index);
		cuts.pop();
		cuts.push(text.length - 3, text.length - 8);
		const pc = computer();
		for (const cut of cuts) await run(pc, sh, text.slice(0, cut));
		expect(read(pc, "argv")).toBe("");
		expect(requests).toEqual([]);
	}, 60_000);

	it("stops without Claude Code, before asking neod", async () => {
		ok();
		const pc = computer({ claude: false });
		const result = await run(pc, sh, script());
		expect(result.code).toBe(1);
		expect(result.out).toContain("Claude Code is not installed");
		expect(requests).toEqual([]);
	});

	it("finds Claude Code where its installer puts it", async () => {
		ok();
		const pc = computer({ claude: false });
		mkdirSync(join(pc.home, ".local/bin"), { recursive: true });
		writeFileSync(join(pc.home, ".local/bin/claude"), FAKE_CLAUDE);
		chmodSync(join(pc.home, ".local/bin/claude"), 0o755);
		expect((await run(pc, sh, script())).code).toBe(0);
	});

	for (const version of ["2.1.325", "2.0.999", "1.9.400"])
		it(`stops with Claude Code ${version}`, async () => {
			ok();
			const pc = computer({ version });
			const result = await run(pc, sh, script());
			expect(result.code).toBe(1);
			expect(result.out).toContain(`${version} is too old`);
			expect(result.out).toContain("2.1.326");
			expect(claudeCalls(pc)).toEqual([]);
			expect(requests).toEqual([]);
		});

	for (const version of ["2.1.326", "2.2.0", "3.0.1"])
		it(`goes on with Claude Code ${version}`, async () => {
			ok();
			expect((await run(computer({ version }), sh, script())).code).toBe(0);
		});

	it("stops where neod manages Claude Code itself", async () => {
		ok();
		const pc = computer();
		mkdirSync(join(pc.home, ".config/neo/claude-marketplace"), {
			recursive: true,
		});
		const result = await run(pc, sh, script());
		expect(result.code).toBe(1);
		expect(result.out).toContain("neod already manages");
		expect(claudeCalls(pc)).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("stops with its own words when Claude Code refuses the certificate, and uses no code", async () => {
		ok();
		const pc = computer();
		writeFileSync(
			join(pc.fake, "fail-marketplace-add"),
			"Failed to download marketplace from https://x: unable to verify the first certificate\n",
		);
		const result = await run(pc, sh, script());
		expect(result.code).toBe(1);
		expect(result.out).toContain(
			"Stopped: Claude Code does not accept neod's certificate at",
		);
		expect(result.out).toContain("unable to verify the first certificate");
		expect(requests).toEqual([]);
		expect(claudeCalls(pc)).toHaveLength(1);
	});

	it("says what Claude Code said when it cannot add or install", async () => {
		ok();
		for (const [what, words] of [
			["marketplace-add", "could not reach neod's plugin list"],
			["marketplace-update", "could not fetch neod's plugin list"],
			["install", "could not install the plugin"],
		] as const) {
			const pc = computer();
			writeFileSync(join(pc.fake, `fail-${what}`), "THEIR-WORDS\n");
			const result = await run(pc, sh, script());
			expect(result.code, what).toBe(1);
			expect(result.out, what).toContain(words);
			expect(result.out, what).toContain("THEIR-WORDS");
		}
		expect(requests).toEqual([]);
	});

	it("replaces an entry of neod that named another address", async () => {
		ok();
		const pc = computer();
		writeFileSync(
			join(pc.fake, "fail-once-marketplace-add"),
			'Cannot add marketplace "neo-os": its source doesn\'t match its extraKnownMarketplaces entry\n',
		);
		const result = await run(pc, sh, script());
		expect(result.code).toBe(0);
		expect(result.out).toContain("another address");
		expect(claudeCalls(pc).slice(0, 3)).toEqual([
			expect.stringContaining("plugin marketplace add"),
			"plugin marketplace remove neo-os",
			expect.stringContaining("plugin marketplace add"),
		]);
	});

	it("goes on when the plugin is already there", async () => {
		ok();
		const pc = computer();
		writeFileSync(join(pc.fake, "fail-enable"), "already enabled\n");
		writeFileSync(join(pc.fake, "fail-update"), "already at latest\n");
		const result = await run(pc, sh, script());
		expect(result.code).toBe(0);
		expect(result.out).not.toContain("already");
	});

	for (const [status, body, words] of [
		[401, { error: "code" }, "already used or has expired"],
		[429, { error: "later", retryAfter: 900 }, "too many tries"],
		[503, { error: "later", retryAfter: 300 }, "cannot take a new computer"],
		[500, { error: "error" }, "answered 500"],
		[404, {}, "answered 404"],
		[200, { device: "d" }, "not understood"],
	] as const)
		it(`saves nothing when neod answers ${status} ${JSON.stringify(body)}`, async () => {
			reply = { status, body };
			const pc = computer();
			const result = await run(pc, sh, script());
			expect(result.code).toBe(1);
			expect(result.out).toContain(words);
			expect(claudeCalls(pc).join()).not.toContain("configure");
		});

	it("says what to take away when the settings cannot be saved", async () => {
		ok();
		const pc = computer();
		writeFileSync(join(pc.fake, "fail-configure"), `bad ${TOKEN}\n`);
		const result = await run(pc, sh, script());
		expect(result.code).toBe(1);
		expect(result.out).toContain("could not save");
		expect(result.out).toContain("Computers");
		expect(result.out).not.toContain(TOKEN);
		expect(result.out).not.toContain("Done.");
	});

	it("says so when neod cannot be reached for the token", async () => {
		ok();
		const pc = computer();
		const result = await run(pc, sh, script("http://127.0.0.1:9"));
		expect(result.code).toBe(1);
		expect(result.out).toContain("could not reach neod");
	});

	it("is what a used or expired code gets: it says so and does nothing", async () => {
		const pc = computer();
		const result = await run(pc, sh, expiredScript());
		expect(result.code).toBe(1);
		expect(result.out).toContain("already used or has expired");
		expect(result.out).toContain("Add a computer");
		expect(read(pc, "argv")).toBe("");
	});

	it("runs as the copied command", async () => {
		ok();
		served = script();
		const pc = computer();
		const result = await run(pc, sh, "", [
			"-c",
			`curl -fsS ${base}/memory/connect/${CODE} | ${sh}`,
		]);
		expect(result.out).toContain("Done.");
		expect(requests.map((r) => r.url)).toEqual([
			`/memory/connect/${CODE}`,
			"/api/memory/device/connect",
		]);
	});
});

describe.runIf(existsSync("/usr/bin/openssl"))(
	"a certificate nothing here knows",
	() => {
		let tls: Server;
		let origin: string;
		beforeAll(async () => {
			const key = join(root, "key.pem");
			const cert = join(root, "cert.pem");
			execFileSync(
				"openssl",
				[
					..."req -x509 -newkey rsa:2048 -nodes -days 2".split(" "),
					"-keyout",
					key,
					"-out",
					cert,
					"-subj",
					"/CN=127.0.0.1",
					"-addext",
					"subjectAltName=IP:127.0.0.1",
				],
				{ stdio: "ignore" },
			);
			tls = createTlsServer(
				{ key: readFileSync(key), cert: readFileSync(cert) },
				answer,
			);
			origin = `https://127.0.0.1:${await listen(tls)}`;
		});
		afterAll(() => {
			tls.close();
		});

		for (const shell of SHELLS)
			it(`stops with a clear sentence, with ${shell}`, async () => {
				ok();
				const pc = computer();
				const result = await run(pc, shellPath(shell), script(origin));
				expect(result.code).toBe(1);
				expect(result.out).toContain(
					"Stopped: this computer does not accept neod's certificate at",
				);
				expect(requests).toEqual([]);
				expect(claudeCalls(pc).join()).not.toContain("configure");
			});
	},
);
