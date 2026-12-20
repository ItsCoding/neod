import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { devCompose, prodCompose } from "./compose.js";

const IP = "172.23.4.2";

describe("devCompose", () => {
	test("the dev stack of an app, as text", () => {
		expect(
			devCompose(
				"hello",
				"/opt/stacks/.images/hello",
				1000,
				1000,
				"172.23.4.2",
			),
		).toMatchInlineSnapshot(`
			"services:
			  init:
			    image: node:26-alpine
			    user: "0:0"
			    network_mode: none
			    command: ["chown", "-R", "1000:1000", "/app/node_modules", "/npm-cache"]
			    volumes:
			      - node_modules:/app/node_modules
			      - npm-cache:/npm-cache
			    restart: "no"
			  dev:
			    image: node:26-alpine
			    user: "1000:1000"
			    init: true
			    working_dir: /app
			    command: ["sh", "-c", "npm install && npm run dev -- --host 0.0.0.0 --port 5173; echo 'the dev server is not running; the container stays up so that container_exec can fix the app'; exec tail -f /dev/null"]
			    environment:
			      HOME: /tmp
			      npm_config_cache: /npm-cache
			    volumes:
			      - "/opt/stacks/.images/hello:/app"
			      - node_modules:/app/node_modules
			      - npm-cache:/npm-cache
			    networks:
			      preview:
			        ipv4_address: 172.23.4.2
			    mem_limit: 2g
			    cpus: 2
			    pids_limit: 512
			    depends_on:
			      init:
			        condition: service_completed_successfully
			    restart: unless-stopped
			    labels:
			      dev.neo.app: "hello"
			      dev.neo.app.role: dev
			networks:
			  preview:
			    external: true
			    name: neo-app-hello
			volumes:
			  node_modules: {}
			  npm-cache: {}
			"
		`);
	});

	test("the app folder is the only host path, quoted as one value", () => {
		const text = devCompose(
			"my-app",
			"/mnt/neo/nas/apps/my app: v2",
			1001,
			994,
			"172.23.4.2",
		);
		const binds = text.split("\n").filter((line) => /^\s+- "?\//.test(line));
		expect(binds).toEqual(['      - "/mnt/neo/nas/apps/my app: v2:/app"']);
		expect(text).toContain('user: "1001:994"');
	});

	test("the dev container is limited, has an init, joins only the app's own network and no other", () => {
		const text = devCompose("hello", "/x", 1000, 1000, IP);
		expect(text).toContain("init: true");
		expect(text).toContain("mem_limit: 2g");
		expect(text).toContain("cpus: 2");
		expect(text).toContain("pids_limit: 512");
		expect(text).toContain("name: neo-app-hello");
		expect(text).not.toContain("neo-proxy");
		expect(text).not.toContain("privileged");
		expect(text).not.toContain("cap_add");
		// the one-shot root service has no network at all
		expect(text).toMatch(
			/init:\n {4}image: .*\n {4}user: "0:0"\n {4}network_mode: none/,
		);
	});

	test("the dev container stays up when the dev server ends or cannot start (A1-I1)", async () => {
		// the real command line, with no npm to find: the `&&` chain fails and the shell must still end up in `tail`
		const line = JSON.parse(
			/command: \["sh", "-c", (".*")\]/.exec(
				devCompose("blank", "/x", 1000, 1000, IP),
			)?.[1] ?? "null",
		) as string;
		expect(line).toContain("; echo ");
		expect(line).toMatch(/exec tail -f \/dev\/null$/);
		const empty = mkdtempSync(join(tmpdir(), "neo-dev-cmd-"));
		const child = spawn("sh", ["-c", line as string], {
			cwd: empty,
			env: { PATH: "/usr/bin:/bin", HOME: empty },
			stdio: "ignore",
		});
		let ended = false;
		child.on("exit", () => {
			ended = true;
		});
		try {
			await new Promise((done) => setTimeout(done, 700));
			expect(ended).toBe(false);
		} finally {
			child.kill("SIGKILL");
			rmSync(empty, { recursive: true, force: true });
		}
	});

	test("refuses an address that is not IPv4", () => {
		expect(() => devCompose("hello", "/x", 1, 1, "172.23.4")).toThrow(/IPv4/);
		expect(() => devCompose("hello", "/x", 1, 1, "x\ny")).toThrow(/IPv4/);
	});

	test("refuses a name, a folder or an id that is not plain", () => {
		expect(() => devCompose("Bad Name", "/x", 1, 1, IP)).toThrow();
		expect(() => devCompose("hello", "relative/path", 1, 1, IP)).toThrow(
			/absolute path/,
		);
		expect(() => devCompose("hello", "/x\ny", 1, 1, IP)).toThrow(
			/absolute path/,
		);
		expect(() => devCompose("hello", "/x", -1, 1, IP)).toThrow(/user id/);
		expect(() => devCompose("hello", "/x", 1, 1.5, IP)).toThrow(/group id/);
	});
});

describe("prodCompose", () => {
	test("the prod stack of an app, as text", () => {
		expect(prodCompose("hello")).toMatchInlineSnapshot(`
			"services:
			  app:
			    image: local/hello:latest
			    pull_policy: never
			    environment:
			      PORT: "3000"
			    volumes:
			      - data:/data
			    healthcheck:
			      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1"]
			      interval: 10s
			      timeout: 3s
			      retries: 6
			      start_period: 5s
			    mem_limit: 1g
			    pids_limit: 512
			    restart: unless-stopped
			    labels:
			      dev.neo.app: "hello"
			      dev.neo.app.role: prod
			volumes:
			  data: {}
			"
		`);
	});

	test("refuses a name that is not an app name", () => {
		expect(() => prodCompose("../x")).toThrow();
	});
});
