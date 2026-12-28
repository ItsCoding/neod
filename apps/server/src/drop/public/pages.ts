import { repoUrl, utcLongDay } from "@neo/shared";
import type { LinkView } from "../internal-protocol.js";
import {
	DIRECT_SCRIPT_PATH,
	ROOM_SCRIPT_PATH,
	SCRIPT_PATH,
	STYLE_PATH,
} from "./assets.js";
import { type IconName, icon } from "./icons.js";
import {
	fill,
	formatSize,
	type Lang,
	PAGE_TEXTS,
	type PageTexts,
} from "./texts.js";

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

function layout(
	lang: Lang,
	title: string,
	body: string,
	scripts: string[] = [],
	mainClass = "",
): string {
	return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${STYLE_PATH}">
</head>
<body>
<main class="card${mainClass === "" ? "" : ` ${mainClass}`}">
${body}
</main>
<footer><a href="${esc(repoUrl())}" rel="noopener noreferrer">${PAGE_TEXTS[lang].source}</a></footer>
${scripts.map((path) => `<script src="${path}"></script>\n`).join("")}</body>
</html>
`;
}

/** The top of a card: an icon, what it is called and one line about it (both already safe as HTML). */
const head = (mark: string, title: string, sub: string, id = ""): string =>
	`<div class="head"><span class="ic">${mark}</span><div class="headt"><h1${id === "" ? "" : ` id="${id}-title"`}>${title}</h1>${sub === "" ? "" : `<p${id === "" ? "" : ` id="${id}-text"`} class="muted">${sub}</p>`}</div></div>`;

const until = (lang: Lang, at: number): string =>
	`<p class="until">${fill(PAGE_TEXTS[lang].until, { day: utcLongDay(at, lang) })}</p>`;

function neutral(lang: Lang): string {
	const t = PAGE_TEXTS[lang];
	return layout(
		lang,
		t.goneTitle,
		`${head(icon("unlink"), t.goneTitle, "")}
<p>${t.goneText}</p>
<p>${t.goneNext}</p>`,
	);
}

const NEUTRAL: Record<Lang, string> = { en: neutral("en"), de: neutral("de") };

/** The one page for everything that is not available. In one language it is the same bytes whatever went wrong. */
export const neutralPage = (lang: Lang): string => NEUTRAL[lang];
export const NEUTRAL_PAGE = NEUTRAL.en;

export function passwordPage(lang: Lang, base: string, wrong: boolean): string {
	const t = PAGE_TEXTS[lang];
	return layout(
		lang,
		t.pwTitle,
		`${head(icon("lock"), t.pwTitle, t.pwText)}
<form method="post" action="${esc(base)}/password">
<label for="password">${t.pwLabel}</label>
<input id="password" name="password" type="password" autocomplete="off" required maxlength="512" autofocus${wrong ? ' aria-invalid="true" aria-describedby="password-error"' : ""}>
${wrong ? `<p id="password-error" class="error" role="alert">${t.pwWrong}</p>` : ""}
<button class="button big" type="submit">${t.pwGo}</button>
</form>`,
	);
}

/** A guest who takes the whole room asks for it once more before the first is done. */
export function busyPage(lang: Lang, base: string): string {
	const t = PAGE_TEXTS[lang];
	return layout(
		lang,
		t.busyTitle,
		`${head(icon("clock"), t.busyTitle, t.busyText)}
<a class="button big" href="${esc(base)}">${t.back}</a>`,
	);
}

/** Downloads and the password form work without scripts; sending and rooms do not, and say so. */
const needsScript = (t: PageTexts): string =>
	`<noscript><p class="error">${t.needsScript}</p></noscript>`;

/** What a download is, by the end of its name. */
const KINDS: [RegExp, IconName, keyof PageTexts][] = [
	[/[.]zip$/i, "archive", "zipFile"],
	[/[.](jpe?g|png|gif|webp|heic|avif)$/i, "image", "picture"],
	[/[.](mp4|mov|webm|mkv|avi)$/i, "video", "video"],
	[/[.](mp3|m4a|wav|flac|ogg)$/i, "audio", "audio"],
	[/[.]pdf$/i, "text", "pdf"],
];

const fileCount = (t: PageTexts, n: number): string =>
	n === 1 ? t.oneFile : fill(t.manyFiles, { n: String(n) });

function downloadPage(
	lang: Lang,
	base: string,
	view: Extract<LinkView, { kind: "download" }>,
): string {
	const t = PAGE_TEXTS[lang];
	const item = view.item;
	const folder = item.kind === "folder";
	const known = KINDS.find(([end]) => end.test(item.name));
	const mark: IconName = folder ? "folder" : (known?.[1] ?? "file");
	const what = folder
		? fileCount(t, item.files.length + item.moreFiles)
		: t[known?.[2] ?? "file"];
	const files = folder
		? `<ul class="files">${item.files
				.map(
					(f) =>
						`<li><span>${esc(f.path)}</span><span class="muted">${formatSize(f.size, lang)}</span></li>`,
				)
				.join("")}${
				item.moreFiles > 0
					? `<li><span class="muted">${fill(t.more, { n: String(item.moreFiles) })}</span></li>`
					: ""
			}</ul>`
		: "";
	const href = `${esc(base)}/item/${esc(item.id)}/${folder ? "zip" : "content"}`;
	const shown = `${esc(base)}/item/${esc(item.id)}/view`;
	const preview =
		item.preview === "image"
			? `<img class="preview" src="${shown}" alt="${esc(item.name)}">\n`
			: item.preview === "video"
				? `<video class="preview" src="${shown}" controls playsinline preload="metadata" aria-label="${esc(item.name)}"></video>\n`
				: "";
	return layout(
		lang,
		item.name,
		`${head(icon(mark), esc(item.name), `${what} · ${formatSize(item.size, lang)}`)}
${preview}${files}
<a class="button big" href="${href}">${icon("download")}${folder ? t.downloadAll : t.download}</a>
${until(lang, view.expiresAt)}`,
	);
}

export function linkPage(
	lang: Lang,
	base: string,
	view: Exclude<LinkView, { kind: "room" }>,
	chunkBytes?: number,
): string {
	const t = PAGE_TEXTS[lang];
	if (view.kind === "pending") {
		return layout(
			lang,
			view.title,
			`${head(icon("clock"), esc(view.title), t.pending)}
<a class="button big" href="${esc(base)}/again">${t.tryAgain}</a>
${until(lang, view.expiresAt)}`,
		);
	}
	if (view.kind === "download") return downloadPage(lang, base, view);
	const say = fill(t.sendText, {
		size: formatSize(view.remainingBytes, lang),
		day: utcLongDay(view.expiresAt, lang),
	});
	return layout(
		lang,
		view.title,
		`${head('<span id="send-icon" class="i i-upload" aria-hidden="true"></span>', esc(view.title), say, "send")}
${needsScript(t)}
<div id="drop-upload" data-base="${esc(base)}" data-remaining="${view.remainingBytes}"${chunkBytes === undefined ? "" : ` data-chunk="${chunkBytes}"`}>
<div id="drop-zone" data-kind="drop">
<input id="drop-input" class="offscreen" type="file" multiple>
<label for="drop-input">${icon("upload")}<b>${t.sendBig}</b><span class="muted">${t.sendDrop}</span></label>
</div>
<ul id="drop-list" aria-live="polite"></ul>
<button id="send-more" class="button big second" type="button" hidden>${t.sendMore}</button>
</div>`,
		[SCRIPT_PATH],
	);
}

/** The part of a room page that only a room allowing direct transfers has (its script is `assets-direct.ts`). */
const directBlock = (t: PageTexts): string => `
<div id="room-direct" hidden>
<details>
<summary>${t.direct}</summary>
<div class="inner">
<p class="muted">${t.directText}</p>
<label for="room-direct-to">${t.to}</label>
<div class="line">
<select id="room-direct-to"></select>
<input id="room-direct-file" type="file" hidden>
<button id="room-direct-send" class="button second" type="button">${t.choose}</button>
</div>
<p id="room-direct-status" class="muted" role="status"></p>
</div>
</details>
<ul id="room-direct-list" aria-live="polite"></ul>
</div>`;

/** What a guest sees of a room: the page that asks for a name once and then shows the feed (the scripts do the rest). */
export function roomPage(
	lang: Lang,
	base: string,
	view: Extract<LinkView, { kind: "room" }>,
	chunkBytes?: number,
): string {
	const t = PAGE_TEXTS[lang];
	const say = fill(t.roomSay, { day: utcLongDay(view.expiresAt, lang) });
	return layout(
		lang,
		view.title,
		`<div id="room" data-base="${esc(base)}" data-direct="${view.directAllowed ? "1" : "0"}">
${head(icon("users"), esc(view.title), say)}
${needsScript(t)}
<form id="room-join">
<label for="room-name">${t.yourName}</label>
<input id="room-name" name="name" maxlength="40" autocomplete="nickname" placeholder="${t.guest}">
<p class="muted">${t.optional}</p>
<p id="room-join-error" class="error" role="alert"></p>
<button class="button big" type="submit">${t.join}</button>
</form>
<div id="room-main" hidden>
<div id="drop-upload" data-noun="room" data-base="${esc(base)}" data-remaining="${view.remainingBytes}"${chunkBytes === undefined ? "" : ` data-chunk="${chunkBytes}"`}>
<div id="drop-zone">
<input id="drop-input" class="offscreen" type="file" multiple>
<label class="button big" for="drop-input">${icon("plus")}${t.add}</label>
</div>
<ul id="drop-list" aria-live="polite"></ul>
</div>
<p id="room-members" class="muted" aria-live="polite"></p>
<p id="room-status" class="muted" role="status"></p>
<div class="line feedhead">
<h2>${t.inRoom}</h2>
<a id="room-all" class="button second" href="${esc(base)}/zip" hidden>${icon("download")}${t.downloadAll}</a>
</div>
<ul id="room-feed" aria-live="polite"></ul>
<div id="room-compose">
<label for="room-text">${t.write}</label>
<div class="line">
<textarea id="room-text" rows="1" placeholder="${t.writeHint}"></textarea>
<button id="room-send" class="button second" type="button">${t.send}</button>
</div>
</div>${view.directAllowed ? directBlock(t) : ""}
</div>
<p id="room-closed" class="error" role="alert" hidden></p>
</div>`,
		view.directAllowed
			? [SCRIPT_PATH, ROOM_SCRIPT_PATH, DIRECT_SCRIPT_PATH]
			: [SCRIPT_PATH, ROOM_SCRIPT_PATH],
		"room",
	);
}
