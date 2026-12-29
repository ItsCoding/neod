// Everything a guest of the public service reads, in English and German. The browser says which; English when it says neither.
// The scripts get their part of this built into them (see assets.ts): they are static files and read the page's language.

export type Lang = "en" | "de";

/** The language a browser asks for (its Accept-Language header): the one of the two it prefers, else English. */
export function languageOf(header: unknown): Lang {
	if (typeof header !== "string") return "en";
	let best: { lang: Lang; weight: number } | undefined;
	for (const part of header.slice(0, 1000).split(",")) {
		const [tag = "", ...params] = part.split(";");
		const lang = tag.trim().toLowerCase().split("-")[0];
		if (lang !== "de" && lang !== "en") continue;
		const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
		const weight = q === undefined ? 1 : Number(q.slice(2));
		if (weight > 0 && (best === undefined || weight > best.weight)) {
			best = { lang, weight };
		}
	}
	return best?.lang ?? "en";
}

const UNITS = ["B", "kB", "MB", "GB", "TB"];

/** 1000-based sizes, one decimal below 10, as the panel shows them. */
export function formatSize(bytes: number, lang: Lang): string {
	let n = Math.max(0, bytes);
	let i = 0;
	while (n >= 1000 && i < UNITS.length - 1) {
		n /= 1000;
		i++;
	}
	const number = i === 0 ? String(Math.round(n)) : n.toFixed(n < 10 ? 1 : 0);
	return `${lang === "de" ? number.replace(".", ",") : number} ${UNITS[i]}`;
}

/** Puts values into the `{blanks}` of a text. */
export const fill = (text: string, values: Record<string, string>): string =>
	text.replace(/[{]([a-z]+)[}]/g, (all, key: string) => values[key] ?? all);

const pagesEn = {
	source: "Source",
	until: "Available until {day}.",
	goneTitle: "Not available",
	goneText:
		"This link cannot be opened. It may have ended or been taken back, the address may be incomplete, or there were too many tries. In that last case, wait 15 minutes.",
	goneNext: "Ask the person who sent it for a new link.",
	pwTitle: "Password needed",
	pwText: "Enter the password you were given.",
	pwLabel: "Password",
	pwGo: "Continue",
	pwWrong: "That password is not right.",
	download: "Download",
	downloadAll: "Download all",
	zipFile: "ZIP file",
	picture: "Picture",
	video: "Video",
	audio: "Audio",
	pdf: "PDF",
	file: "File",
	oneFile: "1 file",
	manyFiles: "{n} files",
	more: "and {n} more",
	pending: "This file is still being uploaded. Look again in a moment.",
	tryAgain: "Try again",
	sendText:
		"Send files to the person who gave you this link. Up to {size}, until {day}.",
	sendBig: "Choose files to send",
	sendDrop: "or drop them here",
	sendMore: "Send more",
	roomSay: "A shared room. Everyone here can add and take files until {day}.",
	yourName: "Your name",
	guest: "Guest",
	optional: "You can leave it empty.",
	join: "Enter the room",
	add: "Add files",
	inRoom: "In this room",
	busyTitle: "Try again in a moment",
	busyText:
		"You are downloading from here already, or many others are right now. Try again when that is done.",
	back: "Back",
	needsScript:
		"This page needs JavaScript. Turn it on in your browser, then open the link again.",
	write: "Write something",
	writeHint: "Text or a link",
	send: "Send",
	direct: "Send a file straight to someone",
	directText:
		"The file goes from your browser to theirs and is not stored. Each of you sees the other's internet address.",
	to: "Send to",
	choose: "Choose a file",
};

export type PageTexts = typeof pagesEn;

const pagesDe: PageTexts = {
	source: "Quellcode",
	until: "Verfügbar bis {day}.",
	goneTitle: "Nicht verfügbar",
	goneText:
		"Dieser Link lässt sich nicht öffnen. Vielleicht ist er abgelaufen oder zurückgezogen, die Adresse ist unvollständig, oder es gab zu viele Versuche. Dann warte 15 Minuten.",
	goneNext: "Bitte die Person, die ihn geschickt hat, um einen neuen Link.",
	pwTitle: "Passwort nötig",
	pwText: "Gib das Passwort ein, das du bekommen hast.",
	pwLabel: "Passwort",
	pwGo: "Weiter",
	pwWrong: "Das Passwort stimmt nicht.",
	download: "Herunterladen",
	downloadAll: "Alle herunterladen",
	zipFile: "ZIP-Datei",
	picture: "Bild",
	video: "Video",
	audio: "Audio",
	pdf: "PDF",
	file: "Datei",
	oneFile: "1 Datei",
	manyFiles: "{n} Dateien",
	more: "und {n} weitere",
	pending: "Die Datei wird noch hochgeladen. Schau gleich noch einmal nach.",
	tryAgain: "Noch einmal versuchen",
	sendText:
		"Schick der Person, von der du diesen Link hast, Dateien. Bis zu {size}, bis {day}.",
	sendBig: "Dateien zum Senden wählen",
	sendDrop: "oder hierher ziehen",
	sendMore: "Mehr senden",
	roomSay:
		"Ein gemeinsamer Raum. Alle hier können bis {day}, Dateien hinzufügen und mitnehmen.",
	yourName: "Dein Name",
	guest: "Gast",
	optional: "Das Feld darf leer bleiben.",
	join: "Raum betreten",
	add: "Dateien hinzufügen",
	inRoom: "In diesem Raum",
	busyTitle: "Versuch es gleich noch einmal",
	busyText:
		"Du lädst hier schon etwas herunter, oder es sind gerade viele andere. Versuch es noch einmal, wenn das fertig ist.",
	back: "Zurück",
	needsScript:
		"Diese Seite braucht JavaScript. Schalte es im Browser ein und öffne den Link dann noch einmal.",
	write: "Schreib etwas",
	writeHint: "Text oder ein Link",
	send: "Senden",
	direct: "Eine Datei direkt an jemanden senden",
	directText:
		"Die Datei geht von deinem Browser zum anderen und wird nicht gespeichert. Ihr seht gegenseitig eure Internetadresse.",
	to: "Senden an",
	choose: "Datei wählen",
};

export const PAGE_TEXTS: Record<Lang, PageTexts> = {
	en: pagesEn,
	de: pagesDe,
};

const uploadEn = {
	sending: "Sending",
	waiting: "Waiting",
	finishing: "Finishing",
	sent: "Sent",
	noRoomLink: "This link has no room left for that file.",
	noRoomRoom: "This room has no room left for that file.",
	goneLink: "This link is not available any more.",
	goneRoom: "This room is not available any more.",
	busy: "Another file is still being sent. Try again when it is done.",
	notSent: "That file could not be sent.",
	notSaved: "That file could not be saved.",
	checkConnection:
		"That file could not be sent. Check the connection and try again.",
	folder: "A folder cannot be sent. Put it in a zip file first.",
	sentOne: "1 file sent",
	sentMany: "{n} files sent",
	arrivedOne: "It arrived. You can close this page, or send more.",
	arrivedMany: "They arrived. You can close this page, or send more.",
};

const uploadDe: typeof uploadEn = {
	sending: "Wird gesendet",
	waiting: "Wartet",
	finishing: "Wird abgeschlossen",
	sent: "Gesendet",
	noRoomLink: "Für diese Datei ist bei diesem Link kein Platz mehr.",
	noRoomRoom: "In diesem Raum ist für diese Datei kein Platz mehr.",
	goneLink: "Dieser Link ist nicht mehr verfügbar.",
	goneRoom: "Dieser Raum ist nicht mehr verfügbar.",
	busy: "Es wird noch eine andere Datei gesendet. Versuch es danach noch einmal.",
	notSent: "Diese Datei konnte nicht gesendet werden.",
	notSaved: "Diese Datei konnte nicht gespeichert werden.",
	checkConnection:
		"Diese Datei konnte nicht gesendet werden. Prüf die Verbindung und versuch es noch einmal.",
	folder:
		"Ein Ordner kann nicht gesendet werden. Pack ihn zuerst in eine ZIP-Datei.",
	sentOne: "1 Datei gesendet",
	sentMany: "{n} Dateien gesendet",
	arrivedOne:
		"Sie ist angekommen. Du kannst die Seite schließen oder mehr senden.",
	arrivedMany:
		"Sie sind angekommen. Du kannst die Seite schließen oder mehr senden.",
};

export const UPLOAD_TEXTS = { en: uploadEn, de: uploadDe };

const roomEn = {
	owner: "Owner",
	you: "you",
	here: "Here now: {names}",
	copy: "Copy",
	copied: "Copied",
	copyFailed: "Could not copy",
	download: "Download",
	oneFile: "1 file",
	manyFiles: "{n} files",
	directLine:
		"{from} sent {name} ({size}) directly to {to}. Nothing is stored.",
	reconnecting: "Reconnecting",
	closed: "This room was closed.",
	gone: "This room is not available any more.",
	passwordAgain: "This room now asks for its password again.",
	enterPassword: "Enter the password",
	full: "This room is full.",
	tooMany: "Too many tries. Wait a few minutes and try again.",
	failed: "That did not work.",
	tooLong: "That text is too long. Put it in a file and send the file.",
	notConnected: "Not connected yet. Try again in a moment.",
	overQuota: "That is more than this room takes.",
	noDirect: "This room does not allow direct transfers.",
	refused: "That could not be done.",
};

const roomDe: typeof roomEn = {
	owner: "Besitzer",
	you: "du",
	here: "Gerade hier: {names}",
	copy: "Kopieren",
	copied: "Kopiert",
	copyFailed: "Kopieren ging nicht",
	download: "Herunterladen",
	oneFile: "1 Datei",
	manyFiles: "{n} Dateien",
	directLine:
		"{from} hat {name} ({size}) direkt an {to} geschickt. Nichts wird gespeichert.",
	reconnecting: "Verbindung wird wiederhergestellt",
	closed: "Dieser Raum wurde geschlossen.",
	gone: "Dieser Raum ist nicht mehr verfügbar.",
	passwordAgain: "Dieser Raum fragt wieder nach seinem Passwort.",
	enterPassword: "Passwort eingeben",
	full: "Dieser Raum ist voll.",
	tooMany:
		"Zu viele Versuche. Warte ein paar Minuten und versuch es noch einmal.",
	failed: "Das hat nicht geklappt.",
	tooLong: "Der Text ist zu lang. Speichere ihn als Datei und sende die Datei.",
	notConnected: "Noch nicht verbunden. Versuch es gleich noch einmal.",
	overQuota: "Mehr nimmt dieser Raum nicht an.",
	noDirect: "In diesem Raum geht das direkte Senden nicht.",
	refused: "Das ging nicht.",
};

export const ROOM_TEXTS = { en: roomEn, de: roomDe };

const directEn = {
	fallback: "Direct connection not possible. Send it through the room instead?",
	useRoom: "Send through the room",
	offered: "Waiting for you",
	waiting: "Waiting for an answer",
	connecting: "Connecting",
	transferring: "Sending",
	done: "Sent directly",
	failed: "Failed",
	declined: "Declined",
	noConnection: "No direct connection",
	progress: "{done} of {all}",
	toPeer: "to {name}",
	fromPeer: "from {name}",
	owner: "Owner",
	someone: "Someone",
	accept: "Accept",
	decline: "Decline",
	cancel: "Cancel",
	dismiss: "Dismiss",
	save: "Save {name}",
	tooLargeDetails: "The connection details are too large to send.",
	tooLarge: "That file is too large to send directly (1 GB at most).",
	otherClosed: "The other side closed the connection.",
	noAnswer: "No answer.",
	unreadable: "The file could not be read.",
	senderClosed: "The sender closed the connection.",
	notMade: "The connection could not be made.",
	incomplete: "The file arrived incomplete.",
	tooMuch: "More arrived than was offered.",
	stopped: "The sender stopped it.",
	nobody: "Nobody else is here to send to.",
};

const directDe: typeof directEn = {
	fallback:
		"Eine direkte Verbindung ist nicht möglich. Stattdessen über den Raum senden?",
	useRoom: "Über den Raum senden",
	offered: "Wartet auf dich",
	waiting: "Wartet auf Antwort",
	connecting: "Verbindet",
	transferring: "Wird gesendet",
	done: "Direkt gesendet",
	failed: "Fehlgeschlagen",
	declined: "Abgelehnt",
	noConnection: "Keine direkte Verbindung",
	progress: "{done} von {all}",
	toPeer: "an {name}",
	fromPeer: "von {name}",
	owner: "Besitzer",
	someone: "Jemand",
	accept: "Annehmen",
	decline: "Ablehnen",
	cancel: "Abbrechen",
	dismiss: "Ausblenden",
	save: "{name} speichern",
	tooLargeDetails: "Die Verbindungsdaten sind zu groß zum Senden.",
	tooLarge: "Die Datei ist zu groß für das direkte Senden (höchstens 1 GB).",
	otherClosed: "Die andere Seite hat die Verbindung beendet.",
	noAnswer: "Keine Antwort.",
	unreadable: "Die Datei konnte nicht gelesen werden.",
	senderClosed: "Die Gegenseite hat die Verbindung beendet.",
	notMade: "Die Verbindung kam nicht zustande.",
	incomplete: "Die Datei ist unvollständig angekommen.",
	tooMuch: "Es kam mehr an als angekündigt.",
	stopped: "Die Gegenseite hat abgebrochen.",
	nobody: "Sonst ist niemand hier, an den du senden kannst.",
};

export const DIRECT_TEXTS = { en: directEn, de: directDe };
