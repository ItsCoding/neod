import { repoUrl } from "@neo/shared";
import type { LinkView } from "../internal-protocol.js";
import {
	DIRECT_SCRIPT_PATH,
	ROOM_SCRIPT_PATH,
	SCRIPT_PATH,
	STYLE_PATH,
} from "./assets.js";

// The pages of the public service: plain HTML from strings, no inline script and no inline style (the CSP forbids both).

const escapes: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};
export const esc = (text: string): string =>
	text.replace(/[&<>"']/g, (c) => escapes[c] as string);

const UNITS = ["B", "KB", "MB", "GB", "TB"];
/** 1000-based sizes, one decimal below 10, as the panel shows them. */
export function formatSize(bytes: number): string {
	let n = Math.max(0, bytes);
	let i = 0;
	while (n >= 1000 && i < UNITS.length - 1) {
		n /= 1000;
		i++;
	}
	return `${i === 0 ? String(Math.round(n)) : n.toFixed(n < 10 ? 1 : 0)} ${UNITS[i]}`;
}

function until(expiresAt: number): string {
	return new Date(expiresAt).toISOString().slice(0, 10);
}

function layout(
	title: string,
	body: string,
	scripts: string[] = [],
	mainClass = "",
): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${STYLE_PATH}">
</head>
<body>
<main${mainClass === "" ? "" : ` class="${mainClass}"`}>
${body}
</main>
<footer><a href="${esc(repoUrl())}" rel="noopener noreferrer">Source</a></footer>
${scripts.map((path) => `<script src="${path}"></script>\n`).join("")}</body>
</html>
`;
}

/** The one page for everything that is not available. It is the same bytes whatever went wrong. */
export const NEUTRAL_PAGE = layout(
	"Not available",
	`<h1>Not available</h1>
<p class="muted">This link is not available.</p>`,
);

export function passwordPage(base: string, wrong: boolean): string {
	return layout(
		"Password needed",
		`<h1>Password needed</h1>
<p class="muted">The person who shared this link asked for a password.</p>
<form method="post" action="${esc(base)}/password">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="off" required maxlength="512" autofocus>
${wrong ? '<p class="error" role="alert">That password is not right.</p>' : ""}
<button class="button" type="submit">Continue</button>
</form>`,
	);
}

export function linkPage(
	base: string,
	view: Exclude<LinkView, { kind: "room" }>,
	chunkBytes?: number,
): string {
	if (view.kind === "pending") {
		return layout(
			view.title,
			`<h1>${esc(view.title)}</h1>
<p class="muted">This file is still being uploaded. Look again in a moment. Available until ${until(view.expiresAt)}.</p>
<a class="button" href="${esc(base)}/again">Try again</a>`,
		);
	}
	if (view.kind === "download") {
		const item = view.item;
		const files =
			item.kind === "folder"
				? `<ul class="files">${item.files
						.map(
							(f) =>
								`<li><span>${esc(f.path)}</span><span class="muted">${formatSize(f.size)}</span></li>`,
						)
						.join("")}${
						item.moreFiles > 0
							? `<li><span class="muted">and ${item.moreFiles} more</span></li>`
							: ""
					}</ul>`
				: "";
		const href = `${esc(base)}/item/${esc(item.id)}`;
		const buttons =
			item.kind === "folder"
				? `<a class="button" href="${href}/zip">Download all (zip)</a>`
				: `<a class="button" href="${href}/content">Download</a>`;
		return layout(
			item.name,
			`<h1>${esc(item.name)}</h1>
<p class="muted">${formatSize(item.size)}${
				item.kind === "folder"
					? `, ${item.files.length + item.moreFiles} ${item.files.length + item.moreFiles === 1 ? "file" : "files"}`
					: ""
			}. Available until ${until(view.expiresAt)}.</p>
${files}
${buttons}`,
		);
	}
	return layout(
		view.title,
		`<h1>${esc(view.title)}</h1>
<p class="muted">Send files to the owner of this link. Up to ${formatSize(view.remainingBytes)} more can be sent. Available until ${until(view.expiresAt)}.</p>
<div id="drop-upload" data-base="${esc(base)}" data-remaining="${view.remainingBytes}"${chunkBytes === undefined ? "" : ` data-chunk="${chunkBytes}"`}>
<div id="drop-zone">
<p>Drop files here</p>
<label for="drop-input">Or choose files</label>
<input id="drop-input" type="file" multiple>
</div>
<ul id="drop-list" aria-live="polite"></ul>
</div>`,
		[SCRIPT_PATH],
	);
}

/** The part of a room page that only a room allowing direct transfers has (its script is `assets-direct.ts`). */
const DIRECT_BLOCK = `
<div id="room-direct" hidden>
<h2>Send straight to someone</h2>
<p class="muted">The file goes from your browser to theirs, without the NUC, and nothing is stored. It works only when both of you can reach each other; if not, you can send it through the NUC. The other person has to accept it first. The other person sees your internet address.</p>
<label for="room-direct-to">Send to</label>
<select id="room-direct-to"></select>
<input id="room-direct-file" type="file" hidden>
<button id="room-direct-send" class="button" type="button">Choose a file</button>
<p id="room-direct-status" class="muted" role="status"></p>
<ul id="room-direct-list" aria-live="polite"></ul>
</div>`;

/** What a guest sees of a room: the page that asks for a name once and then shows the feed (the scripts do the rest). */
export function roomPage(
	base: string,
	view: Extract<LinkView, { kind: "room" }>,
	chunkBytes?: number,
): string {
	return layout(
		view.title,
		`<div id="room" data-base="${esc(base)}" data-direct="${view.directAllowed ? "1" : "0"}">
<h1>${esc(view.title)}</h1>
<p class="muted">Everything sent here is seen by everyone in this room. Available until ${until(view.expiresAt)}.</p>
<form id="room-join">
<label for="room-name">Your name</label>
<input id="room-name" name="name" maxlength="40" autocomplete="nickname" placeholder="Guest">
<p id="room-join-error" class="error" role="alert"></p>
<button class="button" type="submit">Join the room</button>
</form>
<div id="room-main" hidden>
<p id="room-status" class="muted" role="status"></p>
<h2>Here now</h2>
<ul id="room-members" aria-live="polite"></ul>
<ul id="room-feed" aria-live="polite"></ul>
<div id="room-compose">
<label for="room-text">Write something</label>
<textarea id="room-text" rows="3" placeholder="Text or a link"></textarea>
<button id="room-send" class="button" type="button">Send</button>
</div>
<div id="drop-upload" data-noun="room" data-base="${esc(base)}" data-remaining="${view.remainingBytes}"${chunkBytes === undefined ? "" : ` data-chunk="${chunkBytes}"`}>
<div id="drop-zone">
<p>Drop files here, or paste them</p>
<label for="drop-input">Or choose files</label>
<input id="drop-input" type="file" multiple>
</div>
<ul id="drop-list" aria-live="polite"></ul>
</div>${view.directAllowed ? DIRECT_BLOCK : ""}
</div>
<p id="room-closed" class="error" role="alert" hidden></p>
</div>`,
		view.directAllowed
			? [SCRIPT_PATH, ROOM_SCRIPT_PATH, DIRECT_SCRIPT_PATH]
			: [SCRIPT_PATH, ROOM_SCRIPT_PATH],
		"room",
	);
}
