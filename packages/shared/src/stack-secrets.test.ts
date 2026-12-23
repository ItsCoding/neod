import { describe, expect, test } from "vitest";
import { mapRiskValue } from "./stack-risk-keys.js";
import {
	hideAddress,
	hideDevice,
	hideMountOptions,
	hideRiskKey,
	hideUserinfo,
} from "./stack-secrets.js";

describe("mount options", () => {
	test.each([
		["addr=192.168.1.9,vers=3.0,ro", "addr=192.168.1.9,vers=3.0,ro"],
		[
			"username=user,password=Zq7,domain=home",
			"username=user,password=[redacted],domain=home",
		],
		["user=name%Zq7", "user=name%[redacted]"],
		["pass=Zq7,,ro,soft", "pass=[redacted],,[redacted],soft"],
		["password=Zq7,Yt5", "password=[redacted],[redacted]"],
		[
			"somethingnew=Zq7,lowerdir=/a:/b",
			"somethingnew=[redacted],lowerdir=/a:/b",
		],
	])("%s", (options, shown) => {
		expect(hideMountOptions(options)).toBe(shown);
		expect(hideMountOptions(shown)).toBe(shown);
	});
});

describe("addresses", () => {
	test.each([
		["udp://192.168.1.9:514", "udp://192.168.1.9:514"],
		["unixgram:///dev/log", "unixgram:///dev/log"],
		["192.168.1.9:24224", "192.168.1.9:24224"],
		["http://u:p/a@ss@host:3100/push?token=x", "http://[redacted]"],
		// what connects is what stands before the first "/", "?" or "#": nothing after it names the host
		[
			"udp://198.51.100.7:12201/@192.168.1.9:12201",
			"udp://198.51.100.7:12201/[redacted]",
		],
		[
			"tcp://198.51.100.7:514/x?@192.168.1.9:514",
			"tcp://198.51.100.7:514/[redacted]",
		],
		[
			"tcp://198.51.100.7:514#@192.168.1.9:514",
			"tcp://198.51.100.7:514/[redacted]",
		],
		["198.51.100.7:514/@192.168.1.9:514", "198.51.100.7:514/[redacted]"],
		["//198.51.100.7/@192.168.1.9", "//198.51.100.7/[redacted]"],
		["tcp://a:1,b:2", "tcp://[redacted]"],
		["http://u:p,w@host:3100", "http://[redacted]@host:3100"],
		["tcp://[fd00::9]:514", "tcp://[fd00::9]:514"],
		["unix:///run/log.sock", "unix:///run/log.sock"],
		["unixfoo://u:Zq7@host", "unixfoo://[redacted]@host"],
		["https://host/services/collector/Zq7", "https://host/[redacted]"],
		["https://host?token=Zq7", "https://host/[redacted]"],
		["u:Zq7@host:514", "[redacted]@host:514"],
	])("%s", (address, shown) => {
		expect(hideAddress(address)).toBe(shown);
		expect(hideAddress(shown)).toBe(shown);
	});

	test.each([
		["//user:Zq7@ss@nas/share", "//[redacted]@nas/share"],
		["//user:p,w@nas/share", "//[redacted]@nas/share"],
		["//user:Zq/7@nas/share", "//[redacted]"],
		["//token@nas/share", "//[redacted]@nas/share"],
		["mounts //nas:445/a@b and /srv/a@b", "mounts //nas:445/a@b and /srv/a@b"],
	])("the user of %s", (text, shown) => {
		expect(hideUserinfo(text)).toBe(shown);
		expect(hideUserinfo(shown)).toBe(shown);
	});
});

describe("a device", () => {
	test.each([
		["//192.168.1.9/share", "//192.168.1.9/share"],
		[":/export/media", ":/export/media"],
		["//user:Zq7@nas/share", "//[redacted]@nas/share"],
		["//user:p,w@nas/share", "//[redacted]@nas/share"],
		["//user:p w@nas/share", "//[redacted]@nas/share"],
		["//user:123/x@nas/share", "//[redacted]"],
		["//user:p@ss/x@nas/share", "//[redacted]"],
		["//nas/share@home", "//nas/share@home"],
		["https://user:Zq7@nas/dav", "https://[redacted]@nas/[redacted]"],
	])("%s", (device, shown) => {
		expect(hideDevice(device)).toBe(shown);
		expect(hideDevice(shown)).toBe(shown);
	});
});

describe("a stored key", () => {
	const more = "\u001fwrite;0123456789abcdef;web";

	test("of an older neod is hidden, and is left alone when it holds no password", () => {
		expect(
			hideRiskKey(
				'volume_mount|(project)|a:{"o":"password=Zq7","type":"cifs"}',
			),
		).toBe(
			'volume_mount|(project)|a:{"o":"password=[redacted]","type":"cifs"}',
		);
		for (const key of [
			"privileged|web|true",
			`bind_outside_roots|web|/opt/a|b${more}`,
			"volume_mount|(project)|a:driver=rclone",
		])
			expect(hideRiskKey(key)).toBe(key);
	});

	test("with a second part was hidden when it was made, and is never changed", () => {
		for (const value of [
			'a:{"o":"username=[redacted],addr=nas","type":"cifs"}',
			'a:{"o":"file_mode=0600","[redacted]":"x","type":"cifs"}',
			"logging=loki:loki-url=http://[redacted]",
		])
			for (const code of ["volume_mount", "network_driver"]) {
				const key = `${code}|(project)|${value}${more}`;
				expect(hideRiskKey(key)).toBe(key);
			}
	});

	test("changes its value only, never its code, its service or how it is used", () => {
		const key = `network_mode_host|host|host:host\u001fopen;0123456789abcdef;host`;
		const hide = (_code: string, value: string) =>
			value.split("host").join("[redacted]");
		expect(mapRiskValue(key, hide)).toBe(
			"network_mode_host|host|[redacted]:[redacted]\u001fopen;0123456789abcdef;host",
		);
		expect(mapRiskValue("pid_host|host|", hide)).toBe("pid_host|host|");
	});

	test("of a device reservation names its driver options only", () => {
		expect(hideRiskKey('devices|web|gpus:[{"options":{"a":"Zq7"}}]')).toBe(
			'devices|web|gpus:[{"options":{"a":"[redacted]"}}]',
		);
	});
});

test("the time it takes grows with the text only", () => {
	const start = performance.now();
	hideUserinfo(`@${"//a:".repeat(50_000)}`);
	hideRiskKey(`network_driver|web|logging=x:a=b,${"host".repeat(25_000)}`);
	expect(performance.now() - start).toBeLessThan(2000);
});
