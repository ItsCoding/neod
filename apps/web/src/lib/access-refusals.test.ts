import { refusalMessage } from "@neo/shared";
import { observable } from "@trpc/server/observable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trpcError } from "@/test/errors";
import {
	onAccessRefusal,
	QUIET,
	refusalLink,
	refusalOf,
	shownInline,
	watchApiRefusals,
} from "./access-refusals";

const VIEW = refusalMessage("docker", "tailscale", "view");
const OTHER = refusalMessage("hostTerminal", "tailscale", "view");
const HIDDEN = refusalMessage("docker", "internet", "hidden");

/** Runs one operation through the link against a `next` that fails with `error`; resolves with what the caller sees. */
function run(
	type: "mutation" | "query",
	error: unknown,
	context: Record<string, unknown> = {},
) {
	const link = refusalLink({} as never);
	const next = () =>
		observable<never, never>((observer) => {
			observer.error(error as never);
		});
	return new Promise<unknown>((resolve) => {
		link({
			op: { type, path: "x.y", id: 1, input: {}, context, signal: null },
			next,
		}).subscribe({ error: resolve });
	});
}

const heard: unknown[] = [];
onAccessRefusal((refusal) => heard.push(refusal));
afterEach(() => {
	heard.length = 0;
});

describe("refusalOf", () => {
	it("reads the app and the reason from the server's sentence", () => {
		expect(refusalOf(trpcError(VIEW, "FORBIDDEN"))).toEqual({
			app: "docker",
			reason: "view",
			message: VIEW,
		});
		expect(refusalOf(trpcError(HIDDEN, "FORBIDDEN"))?.reason).toBe("hidden");
	});

	it("is nothing for another failure, or the same words under another code", () => {
		expect(refusalOf(trpcError("Nope", "FORBIDDEN"))).toBeUndefined();
		expect(refusalOf(trpcError(VIEW, "INVALID"))).toBeUndefined();
		expect(refusalOf(new Error(VIEW))).toBeUndefined();
		expect(refusalOf(undefined)).toBeUndefined();
	});
});

describe("refusalLink", () => {
	it("tells the listeners about a refused mutation, and the caller still gets the failure", async () => {
		const error = trpcError(VIEW, "FORBIDDEN");
		expect(await run("mutation", error)).toBe(error);
		expect(heard).toEqual([{ app: "docker", reason: "view", message: VIEW }]);
	});

	it("does not announce a refused query: a page says so itself", async () => {
		await run("query", trpcError(HIDDEN, "FORBIDDEN"));
		expect(heard).toEqual([]);
	});

	it("does not announce another failure", async () => {
		await run("mutation", trpcError("Nope", "FORBIDDEN"));
		await run("mutation", new Error("network down"));
		expect(heard).toEqual([]);
	});

	it("keeps quiet for a call that handles the refusal itself, and only for that call", async () => {
		await run("mutation", trpcError(OTHER, "FORBIDDEN"), QUIET.context);
		expect(heard).toEqual([]);
		await run("mutation", trpcError(OTHER, "FORBIDDEN"));
		expect(heard).toHaveLength(1);
	});

	it("stops telling a listener that unsubscribed", async () => {
		const spy = vi.fn();
		const off = onAccessRefusal(spy);
		off();
		await run("mutation", trpcError(VIEW, "FORBIDDEN"));
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("shownInline", () => {
	afterEach(() => {
		document.body.replaceChildren();
	});

	it("sees the sentence in a banner, and not in a toast or when it is absent", () => {
		document.body.innerHTML = `<div role="alert"><p>${VIEW}</p></div><div class="toast"><div>Other</div></div>`;
		expect(shownInline(VIEW)).toBe(true);
		expect(shownInline(OTHER)).toBe(false);
		document.body.innerHTML = `<div class="toast"><div class="tx">${VIEW}</div></div>`;
		expect(shownInline(VIEW)).toBe(false);
	});

	it("sees the sentence in a paragraph with markup around it, and not when a toast is the only place", () => {
		document.body.innerHTML = `<p><strong>Note:</strong> ${VIEW} <a href="/x">More</a></p>`;
		expect(shownInline(VIEW)).toBe(true);
		document.body.innerHTML = `<div id="app"><p>Docker</p></div><div class="toast"><div>${VIEW}</div></div>`;
		expect(shownInline(VIEW)).toBe(false);
	});
});

describe("watchApiRefusals", () => {
	const heardApi: unknown[] = [];
	let unwatch = () => {};
	let off = () => {};
	beforeEach(() => {
		off = onAccessRefusal((refusal) => heardApi.push(refusal));
	});
	afterEach(() => {
		off();
		unwatch();
		heardApi.length = 0;
		vi.unstubAllGlobals();
	});

	const answer = (status: number, body: unknown) =>
		vi.fn().mockResolvedValue(
			new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			}),
		);

	it("announces a refused change on a plain HTTP route, and the caller still gets the answer", async () => {
		const real = answer(403, { error: OTHER });
		vi.stubGlobal("fetch", real);
		window.fetch = real;
		unwatch = watchApiRefusals();
		const response = await window.fetch("/api/files/upload?dir=/tmp", {
			method: "PUT",
		});
		expect(response.status).toBe(403);
		await vi.waitFor(() => expect(heardApi).toHaveLength(1));
		expect(heardApi[0]).toMatchObject({ app: "hostTerminal", reason: "view" });
	});

	it("does not announce a read, another route, another 403 or a success", async () => {
		const real = answer(403, { error: VIEW });
		window.fetch = real;
		unwatch = watchApiRefusals();
		await window.fetch("/api/files/download?path=/x");
		await window.fetch("/trpc/x", { method: "POST" });
		real.mockResolvedValue(
			new Response(JSON.stringify({ error: "Nope" }), { status: 403 }),
		);
		await window.fetch("/api/files/upload", { method: "PUT" });
		real.mockResolvedValue(
			new Response(JSON.stringify({ error: VIEW }), { status: 200 }),
		);
		await window.fetch("/api/files/upload", { method: "PUT" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(heardApi).toEqual([]);
	});

	it("takes the watch down", async () => {
		const real = answer(200, {});
		window.fetch = real;
		const before = window.fetch;
		const stopWatching = watchApiRefusals();
		expect(window.fetch).not.toBe(before);
		stopWatching();
		expect(window.fetch).toBe(before);
	});
});
