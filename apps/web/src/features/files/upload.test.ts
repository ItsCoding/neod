import { describe, expect, it, vi } from "vitest";
import { maybeViaTunnel, sendUpload, tunnelHint } from "./upload";

describe("the Cloudflare body limit hint", () => {
	it("recognises a public name, and not an address, a LAN name or a Tailscale name", () => {
		const at = (hostname: string, protocol = "https:") => ({
			hostname,
			protocol,
		});
		expect(maybeViaTunnel(at("neo.example.com"))).toBe(true);
		expect(maybeViaTunnel(at("192.168.1.5"))).toBe(false);
		expect(maybeViaTunnel(at("localhost"))).toBe(false);
		expect(maybeViaTunnel(at("neo-host.example-tailnet.ts.net"))).toBe(false);
		expect(maybeViaTunnel(at("neo-host.lan"))).toBe(false);
		expect(maybeViaTunnel(at("neo.example.com", "http:"))).toBe(false);
	});

	it("says it only for a big file, and for a 413 or a broken connection", () => {
		const big = 150_000_000;
		expect(tunnelHint(1000, 413)).toBe("");
		expect(tunnelHint(big, 413)).toContain("Cloudflare");
		expect(tunnelHint(big, 500)).toBe("");
		// jsdom's address is http://localhost: a broken connection there is not blamed on a tunnel
		expect(tunnelHint(big, 0)).toBe("");
	});
});

describe("the upload request", () => {
	class FakeXhr {
		static last: FakeXhr;
		url = "";
		upload = {} as { onprogress?: unknown };
		headers: Record<string, string> = {};
		status = 200;
		responseText = "";
		onload?: () => void;
		onerror?: () => void;
		onabort?: () => void;
		onloadend?: () => void;
		constructor() {
			FakeXhr.last = this;
		}
		open(_method: string, url: string) {
			this.url = url;
		}
		setRequestHeader(name: string, value: string) {
			this.headers[name] = value;
		}
		send() {
			this.onload?.();
		}
		abort() {}
	}

	it("names no session for the host, and the session and device for a machine", async () => {
		vi.stubGlobal("XMLHttpRequest", FakeXhr);
		try {
			await sendUpload({
				dir: "/a b",
				name: "x.txt",
				overwrite: false,
				file: new Blob(["x"]),
			});
			const host = new URL(FakeXhr.last.url, "http://x");
			expect(host.pathname).toBe("/api/files/upload");
			expect(host.searchParams.has("session")).toBe(false);
			expect(host.searchParams.has("device")).toBe(false);
			await sendUpload({
				dir: "/home/dev",
				name: "x.txt",
				overwrite: true,
				file: new Blob(["x"]),
				where: { session: "abcde12345", device: "dev-id" },
			});
			const vm = new URL(FakeXhr.last.url, "http://x");
			expect(vm.searchParams.get("session")).toBe("abcde12345");
			expect(vm.searchParams.get("device")).toBe("dev-id");
			expect(vm.searchParams.get("dir")).toBe("/home/dev");
			expect(vm.searchParams.get("overwrite")).toBe("1");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
