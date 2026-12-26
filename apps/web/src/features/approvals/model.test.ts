import type { BrowserAnswer } from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import { closedWords, isBusy, leftText, NOT_HERE } from "./model";

const answer = (over: Partial<BrowserAnswer>): BrowserAnswer => ({
	id: "a",
	browser: "Chrome on Windows",
	network: "lan",
	outcome: "approved",
	answeredBy: { via: "device", device: "Safari on iOS" },
	at: 0,
	...over,
});

describe("what a popup says about a browser answered elsewhere", () => {
	it("names where it was approved", () => {
		expect(closedWords(answer({}))).toMatchObject({
			title: "Already approved",
			text: "You approved Chrome on Windows on Safari on iOS. Nothing to do here.",
		});
		expect(
			closedWords(answer({ answeredBy: { via: "device", device: null } })).text,
		).toBe(
			"You approved Chrome on Windows on another device. Nothing to do here.",
		);
		expect(
			closedWords(answer({ answeredBy: { via: "button", device: null } })).text,
		).toBe("Chrome on Windows was approved with the power button.");
		expect(
			closedWords(answer({ answeredBy: { via: "cli", device: null } })).text,
		).toBe("Chrome on Windows was approved with the command on the server.");
	});

	it("names where it was refused", () => {
		expect(closedWords(answer({ outcome: "refused" }))).toMatchObject({
			title: "Already refused",
			text: "You refused Chrome on Windows on Safari on iOS. Nothing was approved.",
		});
	});

	it("says when nobody answered in time, or the code was wrong too often", () => {
		expect(
			closedWords(answer({ outcome: "expired", answeredBy: null })),
		).toMatchObject({
			title: "This request ran out",
			text: "Nothing was approved. If it was you, sign in again on that browser.",
		});
		expect(closedWords(answer({ outcome: "too-many" }))).toMatchObject({
			title: "Too many wrong codes",
			text: "Nothing was approved.",
		});
	});

	it("says why only refusing works", () => {
		expect(NOT_HERE("internet")).toBe(
			"Approving works on your home network or over Tailscale. From here you can only refuse.",
		);
		expect(NOT_HERE("tailscale")).toBe(
			"Settings is hidden on this network. From here you can only refuse.",
		);
	});

	it("counts the time down", () => {
		expect(leftText(281_000, 0)).toBe("4:41");
		expect(leftText(0, 5000)).toBe("0:00");
	});
});

describe("busy: the phone shows a bar instead of a sheet", () => {
	afterEach(() => {
		document.body.innerHTML = "";
	});
	const focus = (html: string) => {
		document.body.innerHTML = html;
		(document.querySelector("[data-f]") as HTMLElement).focus();
	};
	const idle = { path: "/files", sheetOpen: false };

	it("is not busy with nothing going on, or with a button focused", () => {
		expect(isBusy(document, idle)).toBe(false);
		focus("<button data-f>x</button>");
		expect(isBusy(document, idle)).toBe(false);
		focus('<input data-f type="checkbox">');
		expect(isBusy(document, idle)).toBe(false);
	});

	it.each([
		"<input data-f>",
		'<input data-f type="password">',
		"<textarea data-f></textarea>",
		'<div data-f tabindex="0" contenteditable="true">x</div>',
		'<div class="xterm"><textarea data-f></textarea></div>',
		'<canvas data-f tabindex="0"></canvas>',
		// an app in a frame: what is typed in it is not seen from outside
		'<iframe data-f title="app"></iframe>',
	])("is busy while the owner types: %s", (html) => {
		focus(html);
		expect(isBusy(document, idle)).toBe(true);
	});

	it("is busy in a console or a terminal, and while a sheet is open", () => {
		for (const path of ["/terminal", "/terminal/abc", "/machines/web/console"])
			expect(isBusy(document, { ...idle, path }), path).toBe(true);
		expect(isBusy(document, { ...idle, sheetOpen: true })).toBe(true);
	});
});
