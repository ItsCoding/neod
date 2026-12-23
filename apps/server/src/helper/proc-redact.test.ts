import { describe, expect, test } from "vitest";
import {
	briefCommandLine,
	cleanText,
	redactCommandLine,
} from "./proc-redact.js";

const R = "[redacted]";
const show = (...args: string[]) => redactCommandLine(args);

describe("flags that name a secret", () => {
	test.each([
		[["app", "--password=hunter2"], `app --password=${R}`],
		[
			["app", "--password", "hunter2", "--verbose"],
			`app --password ${R} --verbose`,
		],
		[["app", "--token=abc123", "run"], `app --token=${R} run`],
		[["app", "--api-key", "k-1234", "x"], `app --api-key ${R} x`],
		[["app", "--client-secret=zz"], `app --client-secret=${R}`],
		[
			["openssl", "x509", "-passin", "pass:hunter2"],
			`openssl x509 -passin ${R}`,
		],
		[["app", "--db-password", "with spaces in it"], `app --db-password ${R}`],
	])("%j", (args, expected) => {
		expect(show(...args)).toBe(expected);
	});

	test("a secret flag followed by another flag does not swallow it", () => {
		expect(show("app", "--password", "--verbose")).toBe(
			"app --password --verbose",
		);
	});

	test("a secret flag at the very end has no value to hide", () => {
		expect(show("app", "--token")).toBe("app --token");
	});
});

describe("NAME=value words", () => {
	test.each([
		[["env", "TOKEN=abc", "cmd"], `env TOKEN=${R} cmd`],
		[["env", "DB_PASSWORD=pw", "cmd"], `env DB_PASSWORD=${R} cmd`],
		[
			["docker", "run", "-e", "API_KEY=abc", "img"],
			`docker run -e API_KEY=${R} img`,
		],
		[["app", "api_key=abc"], `app api_key=${R}`],
		[["app", "SECRET=x"], `app SECRET=${R}`],
		[["app", "AWS_SECRET_ACCESS_KEY=x"], `app AWS_SECRET_ACCESS_KEY=${R}`],
	])("%j", (args, expected) => {
		expect(show(...args)).toBe(expected);
	});

	test("an ordinary NAME=value stays", () => {
		expect(show("env", "LANG=C", "PATH=/usr/bin", "cmd")).toBe(
			"env LANG=C PATH=/usr/bin cmd",
		);
	});
});

describe("-p<password>", () => {
	test("a value stuck to a single-dash p is hidden", () => {
		expect(show("mysql", "-uroot", "-psecret", "db")).toBe(
			`mysql -uroot -p${R} db`,
		);
	});

	test("-p with its value as the next word is a port or a path and stays", () => {
		expect(show("app", "-p", "8080")).toBe("app -p 8080");
	});

	test("docker-proxy's long single-dash options stay readable", () => {
		expect(
			show("/usr/bin/docker-proxy", "-proto", "tcp", "-host-port", "8080"),
		).toBe("/usr/bin/docker-proxy -proto tcp -host-port 8080");
	});

	test("a double-dash option is not mistaken for it", () => {
		expect(show("app", "--port=80", "--publish")).toBe(
			"app --port=80 --publish",
		);
	});
});

describe("credentials inside a word", () => {
	test.each([
		[
			["git", "clone", "https://user:pw@host/repo.git"],
			`git clone https://${R}@host/repo.git`,
		],
		[["app", "postgres://u:pw@h:5432/db"], `app postgres://${R}@h:5432/db`],
		[
			[
				"git",
				"clone",
				"https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r",
			],
			`git clone https://${R}@github.com/o/r`,
		],
		[
			["curl", "https://x.test/?access_token=abc&a=1"],
			`curl https://x.test/?access_token=${R}&a=1`,
		],
		[
			["curl", "-H", "Authorization: Bearer abcdef123456", "https://x.test"],
			`curl -H Authorization: ${R} https://x.test`,
		],
		[
			["curl", "-H", "Authorization: Basic dXNlcjpwdw==", "u"],
			`curl -H Authorization: ${R} u`,
		],
		[
			["curl", "-u", "user:pw", "https://x.test"],
			`curl -u user:${R} https://x.test`,
		],
		[
			["curl", "--user=user:pw", "https://x.test"],
			`curl --user=user:${R} https://x.test`,
		],
	])("%j", (args, expected) => {
		expect(show(...args)).toBe(expected);
	});

	test("curl -u with a user and no password is kept", () => {
		expect(show("curl", "-u", "alice", "x")).toBe("curl -u alice x");
	});

	test.each([
		"ghp_abcdefghijklmnopqrstuvwxyz0123456789",
		"github_pat_11ABCDEFG0abcdefghijklmnop_qrstuv",
		"glpat-abcdefghijklmnop1234",
		"xoxb-1234567890-abcdefghij",
		"sk-abcdefghijklmnopqrstuvwxyz",
		"AKIAABCDEFGHIJKLMNOP",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
	])("a well-known token shape %s is hidden wherever it is", (token) => {
		const out = show("app", `--data=x${token}y`, token);
		expect(out).not.toContain(token);
		expect(out).toContain(R);
	});
});

describe("programs whose arguments are hidden whole", () => {
	test.each([
		["sshpass", "-p", "hunter2", "ssh", "host"],
		["/usr/bin/chpasswd", "alice:hunter2"],
		["htpasswd", "-b", "file", "alice", "hunter2"],
		["/usr/sbin/mount.cifs", "//nas/x", "/mnt", "-o", "password=hunter2"],
	])("%j", (...args) => {
		const out = show(...args);
		expect(out).not.toContain("hunter2");
		expect(out).toContain("[arguments hidden]");
	});

	test("with no arguments only the program is shown", () => {
		expect(show("passwd")).toBe("passwd");
	});
});

describe("a program that rewrote its title into one string", () => {
	test("flags inside it are still found", () => {
		const out = show("app --password hunter2 --token=abc run");
		expect(out).not.toContain("hunter2");
		expect(out).not.toContain("abc");
		expect(out).toContain("run");
	});
});

describe("shapes found in review (R3 PR-I2)", () => {
	test("1: redis-cli -a, and the other programs whose own flag takes a secret", () => {
		expect(show("redis-cli", "-a", "S3cretPw", "ping")).toBe(
			`redis-cli -a ${R} ping`,
		);
		expect(show("openssl", "enc", "-k", "pw1", "-in", "x")).toBe(
			`openssl enc -k ${R} -in x`,
		);
		expect(show("ldapsearch", "-w", "pw2", "-b", "dc=x")).toBe(
			`ldapsearch -w ${R} -b dc=x`,
		);
		expect(show("mongosh", "-p", "pw3", "host")).toBe(`mongosh -p ${R} host`);
		// the same flag of another program is not a password
		expect(show("ls", "-a", "dir")).toBe("ls -a dir");
	});

	test("2: curl's stuck -uuser:password", () => {
		expect(show("curl", "-uadmin:hunter22", "https://x.test")).toBe(
			`curl -uadmin:${R} https://x.test`,
		);
		expect(show("mysql", "-uroot", "db")).toBe("mysql -uroot db");
	});

	test("3: Samba's user%password after -U and in --user=", () => {
		expect(show("smbclient", "//nas/share", "-U", "alice%S3cret")).toBe(
			`smbclient //nas/share -U alice%${R}`,
		);
		expect(show("curl", "--user=bob%S3cret", "x")).toBe(
			`curl --user=bob%${R} x`,
		);
	});

	test("4: a command inside sh -c, and a hidden program behind env", () => {
		const a = show("sh", "-c", "mysqladmin ping -pS3cret || exit 1");
		expect(a).not.toContain("S3cret");
		expect(a).toContain("mysqladmin [arguments hidden]");
		const b = show("sh", "-c", "sshpass -p S3cret ssh host");
		expect(b).not.toContain("S3cret");
		const c = show("/usr/bin/env", "sshpass", "-p", "S3cret", "ssh", "host");
		expect(c).not.toContain("S3cret");
		const d = show("sh", "-c", "mysql -uroot -pS3cret -e 'select 1'");
		expect(d).not.toContain("S3cret");
		expect(d).toContain("-uroot");
		const e = show(
			"bash",
			"-c",
			"curl -H 'Authorization: Bearer abcdef123456' x",
		);
		expect(e).not.toContain("abcdef123456");
		// a secret flag with a value that holds spaces, inside the inner command
		expect(show("sh", "-c", "app --password hunter2 run")).toBe(
			`sh -c app --password ${R} run`,
		);
	});

	test("5: a second name before an = (--env=NAME=value, --set=auth.pass=x, mount options)", () => {
		expect(show("docker", "run", "--env=REDIS_PASS=hunter22", "img")).toBe(
			`docker run --env=REDIS_PASS=${R} img`,
		);
		expect(show("helm", "--set=auth.pass=x1", "chart")).toBe(
			`helm --set=auth.pass=${R} chart`,
		);
		expect(
			show("mount", "-o", "username=u,password=pw9,vers=3.0", "//a/b"),
		).toBe(`mount -o username=u,password=${R} //a/b`);
		expect(show("app", "--env=LANG=C", "--set=color=blue")).toBe(
			"app --env=LANG=C --set=color=blue",
		);
	});

	test("6: a URL password with a slash or an at sign", () => {
		const a = show("app", "postgres://app:ab/cd+ef@db/app");
		expect(a).not.toContain("cd+ef");
		const b = show("app", "postgres://app:p@ss@db/app");
		expect(b).not.toContain("ss@");
		expect(b).toBe(`app postgres://${R}@db/app`);
		expect(show("app", "https://registry:443/@scope/pkg")).toBe(
			"app https://registry:443/@scope/pkg",
		);
	});

	test("7: a value that starts with a dash, cookies, JSON members, openssl -k", () => {
		expect(show("app", "--password", "-Xy7")).toBe(`app --password ${R}`);
		expect(show("app", "--password", "-v")).toBe("app --password -v");
		expect(show("curl", "-H", "Cookie: sid=abc123; a=b", "x")).toBe(
			`curl -H Cookie: ${R} x`,
		);
		expect(show("curl", "-b", "sid=abc123", "x")).not.toContain("abc123");
		const json = show("app", '{"user":"a","pass":"s3cr3t pw","n":1}');
		expect(json).not.toContain("s3cr3t");
		expect(json).toContain('"user":"a"');
	});

	test("a title padded with several NULs is still one title, split into words", () => {
		const out = show("app --password hunter2 --verbose");
		expect(out).toBe(`app --password ${R} --verbose`);
	});
});

describe("hostile and large input", () => {
	test("newlines, tabs, ESC and NUL-like controls become nothing or one space", () => {
		const out = show("app", "a\nb\tc", "\u001b[31mred\u001b[0m", "x\u0000y");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
		expect(out).not.toMatch(/[\u0000-\u001f\u007f]/);
	});

	test("a secret flag split by a newline is still recognised", () => {
		expect(show("app", "--pass\nword=hunter2")).not.toContain("hunter2");
	});

	test("direction marks and zero-width characters are removed", () => {
		const marks = String.fromCharCode(0x202e, 0x200b, 0x2066, 0xfeff, 0x2028);
		const out = show("app", `${marks}gnp.exe`, `a${marks}b`);
		expect(out).toBe("app gnp.exe ab");
	});

	test("invalid UTF-8 (already decoded to U+FFFD) is shown as a question mark", () => {
		const text = new TextDecoder().decode(
			Uint8Array.from([0x61, 0xff, 0xfe, 0x62]),
		);
		expect(show("app", text)).toBe("app a??b");
	});

	test("the result is at most 200 characters and says it was cut", () => {
		const out = show("app", "x".repeat(5000));
		expect(out.length).toBe(200);
		expect(out.endsWith("…")).toBe(true);
	});

	test("a cut never leaves half of a surrogate pair", () => {
		const out = show("a", "\u{1F600}".repeat(300));
		expect(out.length).toBeLessThanOrEqual(200);
		expect(out).not.toMatch(/[\ud800-\udbff]$|^[\udc00-\udfff]/);
		expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
	});

	test("200 arguments finish at once", () => {
		const started = Date.now();
		const out = show(
			"app",
			...Array.from({ length: 200 }, (_, i) => `--opt${i}=${i}`),
		);
		expect(out.length).toBeLessThanOrEqual(200);
		expect(Date.now() - started).toBeLessThan(500);
	});

	test("patterns built to make a regular expression slow finish at once", () => {
		const started = Date.now();
		show(
			"app",
			`${"token".repeat(800)}=x`,
			`${"a".repeat(4000)}://`,
			`--${"pass".repeat(1000)}`,
			`${"?a=".repeat(1300)}`,
		);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test("an empty command line is empty", () => {
		expect(redactCommandLine([])).toBe("");
	});

	test("an ordinary command line is untouched", () => {
		expect(
			show(
				"/usr/bin/node",
				"/opt/neo/current/app/dist/main.js",
				"--port",
				"8080",
			),
		).toBe("/usr/bin/node /opt/neo/current/app/dist/main.js --port 8080");
	});
});

// The command lines the review of the process history tried. S3cretPw is the secret of each.
describe("command lines a home server runs", () => {
	const lines = [
		"mosquitto_sub -h localhost -u user -P S3cretPw -t x",
		"mosquitto_pub -u user -P S3cretPw -t x -m 1",
		"docker login -u user -p S3cretPw registry.example.com",
		"ipmitool -H 192.168.1.9 -U admin -P S3cretPw power status",
		"redis-cli AUTH S3cretPw",
		"redis-cli -a S3cretPw ping",
		"nmcli dev wifi connect home password S3cretPw",
		"rclone mount remote: /mnt --rc-pass S3cretPw",
		"restic -r rest:https://user:S3cretPw@192.168.1.10:8000/ backup /srv",
		"ffmpeg -i rtsp://user:S3cretPw@192.168.1.20/stream out.mp4",
		"mariadb-dump -uroot -pS3cretPw db",
		"mysqldump --user=root --password=S3cretPw db",
		"psql postgresql://user:S3cretPw@db/app",
		"cloudflared tunnel run --token S3cretPwS3cretPw",
		"openvpn --config x --auth-user-pass /etc/x",
		"rar a -hpS3cretPw a.rar b",
		"7z a -pS3cretPw a.7z b",
		"smbclient //nas/x -U user%S3cretPw",
		"snmpwalk -v3 -u user -A S3cretPw -X S3cretPw 192.168.1.1",
		"snmpwalk -v2c -c S3cretPw 192.168.1.1",
		"sqlplus user/S3cretPw@db",
		"lftp -u user,S3cretPw ftp.example.com",
		"curl -u user:S3cretPw https://example.com",
		"curl -H X-Plex-Token:S3cretPw https://example.com",
		"node server.js --jwt S3cretPw",
		"minio server --psk S3cretPw",
		"xfreerdp /u:user /p:S3cretPw /v:192.168.1.5",
		"vncviewer -passwd S3cretPw",
		"borg create --encryption-passphrase S3cretPw x",
		"wpa_passphrase home S3cretPw",
		"mc alias set nas http://192.168.1.10:9000 user S3cretPw",
		"influx -username user -password S3cretPw",
		"pg_dump --dbname=postgres://user:S3cretPw@db/app",
		"java -Dspring.datasource.password=S3cretPw -jar app.jar",
		"tailscale up --authkey S3cretPw",
		"wget --user=user --password=S3cretPw http://example.com",
	];

	test("are all 36 of them", () => {
		expect(lines).toHaveLength(36);
	});

	test.each(lines)("%s", (line) => {
		const args = line.split(" ");
		for (const given of [
			args,
			// the same as one string: a rewritten title, or what stands behind `sh -c`
			[line],
			["sh", "-c", line],
			["sudo", ...args],
		]) {
			expect(redactCommandLine(given)).not.toContain("S3cretPw");
			expect(briefCommandLine(given)).not.toContain("S3cretPw");
		}
	});

	test.each([
		[["mosquitto_sub", "-PS3cretPw", "-t", "x"], `mosquitto_sub -P${R} -t x`],
		[["snmpwalk", "-cS3cretPw", "192.168.1.1"], `snmpwalk -c${R} 192.168.1.1`],
		[["vncviewer", "-passwd", "S3cretPw", "nas"], `vncviewer -passwd ${R} nas`],
		[["podman", "login", "-p", "S3cretPw"], `podman login -p ${R}`],
		[["redis-cli", "AUTH", "user", "S3cretPw"], `redis-cli AUTH ${R} ${R}`],
		[["mc", "config", "host", "add", "S3cretPw"], "mc [arguments hidden]"],
		[
			["nmcli", "c", "modify", "wifi-sec.psk", "S3cretPw"],
			`nmcli c modify wifi-sec.psk ${R}`,
		],
		[["xfreerdp", "/u:user", "/p:S3cretPw"], `xfreerdp /u:user /p:${R}`],
	])("%j", (args, expected) => {
		expect(show(...args)).toBe(expected);
	});

	test.each([
		["docker run -p 8080:80 -c 512 nginx"],
		["java -Duser.dir=/srv/mc -jar server.jar"],
		["rsync -a -P /srv/mc /mnt/x"],
		["ssh -p 22 -c aes128-ctr host"],
		["tar -czf /tmp/mc /srv"],
	])("nothing is hidden that is no secret: %s", (line) => {
		expect(redactCommandLine(line.split(" "))).toBe(line);
	});

	test("at most the first KiB is looked at, and the answer says it was cut", () => {
		const long = `--token=${"x".repeat(2000)}`;
		expect(show("app", long, "after")).toBe(`app --token=${R} …`);
		// a word the cut falls into, far behind what is shown, goes as a whole: half a secret has no known shape
		const out = show(
			"app",
			`--token=${"x".repeat(990)}`,
			"https://user:S3cretPwS3cretPw@example.com/",
		);
		expect(out).toBe(`app --token=${R} …`);
	});

	test("many addresses in one command line are masked at once", () => {
		const hostile = "a://b:c".repeat(585);
		const started = performance.now();
		for (let i = 0; i < 64; i += 1) show("app", hostile);
		expect(performance.now() - started).toBeLessThan(250);
	});
});

// a lookup by name must not find what every object has
test.each([
	["grep -rn constructor src"],
	["app toString -a valueOf"],
	["constructor -P x"],
	["__proto__ hasOwnProperty -c y"],
])("a word that names a member of every object breaks nothing: %s", (line) => {
	expect(redactCommandLine(line.split(" "))).toBe(line);
	expect(() => briefCommandLine(line.split(" "))).not.toThrow();
});

// What the history keeps of a command line: the program and its first argument.
describe("briefCommandLine", () => {
	test.each([
		[
			["/usr/bin/node", "/app/server.js", "--port", "8080"],
			"node /app/server.js",
		],
		[["restic", "-r", "/mnt/repo", "backup", "/srv"], "restic backup"],
		[["restic", "--repo=/mnt/repo", "backup"], "restic backup"],
		[["tailscale", "up", "--authkey", "tskey-x"], "tailscale up"],
		[["caddy", "run", "--config", "/etc/c.json"], "caddy run"],
		// what follows an option may be its value: left out
		[["java", "-Xmx2g", "-jar", "app.jar"], "java"],
		[["qemu-system-x86_64", "-name", "guest=web-01"], "qemu-system-x86_64"],
		[["app", "--", "run"], "app run"],
		[["postgres: immich immich [local] idle"], "postgres: immich"],
		[["sh", "-c", "mysqldump -pS3cretPw db"], "sh"],
		// an argument that is, or may hold, a secret
		[["curl", "https://example.com/hook/S3cretPw"], "curl"],
		[["curl", "example.com/hook/S3cretPw"], "curl"],
		[["app", "https://example.com/hook/S3cretPw"], "app"],
		[["app", "PASSWORD=S3cretPw"], "app"],
		[["env", "API=S3cretPw", "server"], "env"],
		[["app", "connect user S3cretPw"], "app"],
		[["sshpass", "-p", "S3cretPw", "ssh", "host"], "sshpass"],
		[["mc", "alias", "set"], "mc"],
		[["xfreerdp", "/u:user", "/p:S3cretPw"], "xfreerdp"],
		[["echo", `ghp_${"a".repeat(36)}`], "echo"],
		[["app"], "app"],
	])("%j", (args, expected) => {
		expect(briefCommandLine(args)).toBe(expected);
	});

	test("is at most 80 characters", () => {
		const out = briefCommandLine(["app", `/${"x".repeat(300)}`]);
		expect(out).toHaveLength(80);
		expect(out.endsWith("…")).toBe(true);
	});

	test("of an empty command line is empty", () => {
		expect(briefCommandLine([])).toBe("");
	});
});

describe("cleanText", () => {
	test("collapses white space and trims", () => {
		expect(cleanText("  a \n\t b  ", 50)).toBe("a b");
	});

	test("cuts at the limit with an ellipsis", () => {
		expect(cleanText("abcdefghij", 5)).toBe("abcd…");
		expect(cleanText("abcde", 5)).toBe("abcde");
	});
});
