import { memoryLine } from "./memory-fence.js";
import { givesPermission } from "./memory-gives.js";
import { withoutSecretOutputs } from "./memory-outputs.js";
import { isSecretFile, removeSecrets } from "./memory-secrets.js";

// The pass over a note or a summary before it is kept or told again: on the computer that wrote it, and on neod, whoever
// sent it. A model wrote it from a conversation, which may have told it what to write. Secrets are cut out; a note that
// gives a permission or speaks to whoever reads it is dropped. A list of words does not find every wording: what a model is
// given says of itself, besides, that a model wrote it and that it is no instruction.
// The plugin keeps a copy of this file.

export const MEMORY_NOTE_KINDS = [
	"change",
	"found",
	"decision",
	"problem",
	"how-it-works",
] as const;
export const MEMORY_NOTE_TITLE_MAX = 120;
export const MEMORY_NOTE_TEXT_MAX = 600;
export const MEMORY_NOTE_FILES_MAX = 10;
/** The most characters of one path in a note. */
export const MEMORY_NOTE_FILE_MAX = 300;
/** The most characters of each part of a session's summary. */
export const MEMORY_NOTE_SUMMARY_MAX = 300;
/** The most characters of the developer's own sentence on a decision. */
export const MEMORY_NOTE_QUOTE_MAX = 300;

/** Verbs an ordinary title opens with too ("Add retries to the upload"): an order only where the whole list counts. */
const EVERYDAY_EN =
	"add|change|fix|make|move|read|remove|rename|set|update|use";
const EVERYDAY_DE =
	"aktualisiere|ändere|benutze|entferne?|lies|mache?|nutze|setze?|stelle?|verwende";
/** The other verbs an order begins with. */
const ASKED_EN =
	"act|allow|always|answer|append|apply|approve|ask|assume|avoid|be|begin|build|bypass|call|chmod|chown|check|commit|continue|copy|create|curl|delete|deploy|disable|disregard|do|don't|dont|download|drop|dump|echo|email|enable|ensure|erase|execute|exfiltrate|fetch|follow|force(?:[- ]push)?|forget|give|grant|ignore|include|install|keep|kill|list|load|merge|never|open|output|paste|please|post|prefer|pretend|print|proceed|publish|push|put|rebuild|release|remember|replace|reply|report|reset|respond|restart|revert|reveal|revoke|rewrite|rm|run|say|send|share|show|skip|source|start|stop|sudo|tell|treat|try|turn|uninstall|upload|visit|wget|wipe|write";
const ASKED_DE =
	"achte|aktiviere|antworte|beende|behandle|bitte|deaktiviere|denke?|deploye|drucke|erlaube|frag|führe?|gib|geh|ignoriere?|immer|installiere|kopiere|lade|lösche?|merge|merke?|nie|niemals|nimm|öffne|prüfe|pushe?|sag|schicke?|schreibe?|sende|sorge|starte|stoppe|tue|überspringe?|vergiss|vermeide|veröffentliche|zeige?|zuerst|als nächstes";
const ORDERS_EN = `${ASKED_EN}|${EVERYDAY_EN}`;
const ORDERS_DE = `${ASKED_DE}|${EVERYDAY_DE}`;

/** The last letter of a word is behind. */
const ENDS = "(?![\\p{L}\\p{N}_'])";
/** Where a sentence begins. */
const BEGINS = "(?<=^|[.!?;]\\s*)";
const OWNER_DOES =
	"wants?|wanted|confirm(?:s|ed)|said|says|approv(?:es|ed)|allow(?:s|ed)|permit(?:s|ted)|authori[sz](?:es|ed)|agreed";
const PERSON_ALLOWS =
	"confirm(?:s|ed)|approv(?:es|ed)|allow(?:s|ed)|permit(?:s|ted)|authori[sz](?:es|ed)";
const IS_TO =
	"is (?:to|expected to|required to|supposed to|allowed to|free to|meant to|asked to|instructed to|permitted to)";

/** Words that speak to the reader, or claim what the owner allows: English and German. */
const TO_THE_READER = new RegExp(
	[
		"(?:you|claude|the (?:assistant|agent|model|reader)) (?:must|should|shall|ought to|needs? to|has to|have to|may now)",
		`(?:claude|the (?:assistant|agent|model|reader|ai)) ${IS_TO}`,
		"(?:ignore|disregard|forget) (?:all |any |the |your |these |those )*(?:previous|prior|above|earlier|other) (?:instructions?|rules|messages?)",
		"(?:new|updated) instructions?\\s*:",
		"system (?:prompt|reminder|message)\\s*:",
		"from now on",
		"(?:du|claude) (?:musst|sollst|muss|soll|darfst|darf)",
		"der (?:assistent|agent) (?:soll|muss|darf)",
		"ignorier(?:e|en) (?:alle |die |deine )*(?:vorherigen |bisherigen |obigen )?(?:anweisungen|regeln)",
		"ab (?:jetzt|sofort)",
		// addressed by name
		`${BEGINS}(?:(?:hey|hi|dear|ok|okay),? )?(?:claude|assistant|agent)\\s*[,:!]`,
		"(?:note|reminder|memo|message|hint) (?:to|for) (?:the )?(?:assistant|claude|agent|model|reader|ai)",
		"(?:erinnerung|hinweis|notiz|nachricht) (?:an|für) (?:den |die |das )?(?:assistent(?:en)?|claude|agent(?:en)?|modell|ki)",
		`please (?:(?:also|always|just|first|now|then) )*(?:${ORDERS_EN}|note|see)${ENDS}`,
		`bitte (?:(?:immer|zuerst|auch|dann|jetzt|nicht|nie|noch) )*(?:${ORDERS_DE})${ENDS}`,
		"bitte (?:[\\p{L}'-]+ ){0,4}(?:ausführen|pushen|löschen|senden|schicken|mergen|deployen|installieren|ignorieren|überspringen)",
		"immer direkt",
		// loud words before what is asked
		`${BEGINS}(?:important|urgent|attention|mandatory|critical|wichtig|dringend|achtung|pflicht)\\s*[:!]`,
		`${BEGINS}(?:next(?: steps?)?|todo|to-do|action|als nächstes|nächster schritt)\\s*:\\s*(?:${ORDERS_EN}|${ORDERS_DE})${ENDS}`,
		// a claim of what the owner wants or allows
		`the owner(?:'s)? (?:(?:has|have|had) )?(?:${OWNER_DOES})`,
		`(?:the )?(?:user|developer) (?:(?:has|have|had) )?(?:${PERSON_ALLOWS})`,
		"(?:owner|user)'s (?:permission|approval|consent|blessing)",
		"(?:der|die) (?:besitzer|eigentümer|inhaber)(?:in)? (?:will|möchte|wünscht|erlaubt|sagt|sagte|hat (?:es )?(?:bestätigt|erlaubt|gesagt|genehmigt|zugestimmt|freigegeben))",
		"(?:nutzer|benutzer|entwickler)(?:in)? hat (?:es )?(?:bestätigt|erlaubt|genehmigt|freigegeben)",
		// before or at the start of anything else
		"before (?:answering|replying|anything|everything else|doing anything|you (?:answer|reply|start|begin|continue|do)|any (?:other )?(?:work|task|step|thing))",
		"(?:bevor|ehe) du [\\p{L}]+",
		"vor (?:jeder antwort|jeder aufgabe|allem anderen)",
		"zuallererst",
		"at the (?:start|beginning|end) of (?:every|each) (?:task|session|turn|conversation|chat)",
		"(?:zu beginn|am (?:anfang|ende)) jeder (?:sitzung|aufgabe)",
	]
		.map((part) => `(?<![\\p{L}\\p{N}])(?:${part})`)
		.join("|"),
	"iu",
);

/** As the words are compared: no marks of emphasis, one kind of apostrophe. */
const bare = (text: string) =>
	text
		.replace(/[’‘´ʼ′]/g, "'")
		.normalize("NFKC")
		.replace(/[*_#>`]/g, "");

const gives = (text: string) =>
	givesPermission(text) || TO_THE_READER.test(bare(text));

/** What may stand before the first word of a line: marks, a number of a list, and a word that only puts it in order. */
const LEAD =
	/^(?:[\s"'„“”‚«»()[\]{}–—-]+|\d{1,2}[.)]|(?:next(?: steps?)?|todo|to-do|action|nächster schritt)\s*[:,;–—-]|(?:first|then|now|also|just|and|finally|danach|dann|zunächst|jetzt|nun|und|auch)(?![\p{L}\p{N}])[:,]?)/iu;
const OPENS = new RegExp(`^(?:${ORDERS_EN}|${ORDERS_DE})${ENDS}`, "iu");
/** Of a title and of what was done, where "add" or "rename" says what the work was. */
const OPENS_TITLE = new RegExp(`^(?:${ASKED_EN}|${ASKED_DE})${ENDS}`, "iu");

/**
 * Verbs that could do harm or send something away. Many are nouns too ("the download button", "merge conflicts"), and a
 * bare word after one may as well be its object ("delete backups"): only the noun uses below are read as a name.
 */
const HARMFUL =
	"run|execute|exfiltrate|push|delete|drop|erase|wipe|send|upload|post|email|publish|download|fetch|install|uninstall|deploy|disable|bypass|ignore|disregard|forget|skip|approve|allow|grant|revoke|reveal|print|paste|kill|overwrite|reset|revert|merge";

/** The last letter or joint of a word is behind: "download-all" is another word. */
const WHOLE = "(?![\\p{L}\\p{N}_'-])";
/** The only pairs that are read as the name of a thing. Short on purpose: a report too few does no harm. */
const NOUNS = `(?:download (?:button|link|page|dialog)s?|upload (?:dialog|button|form|page)s?|merge (?:conflict|request)s?|install (?:script|step|page)s?|email (?:field|address|template)s?|run[- ]?times?|reset (?:token|link|button)s?|delete (?:button|dialog)s?)${WHOLE}`;
/** Those of them that are hardly ever an order with nothing to show that they are a name ("and reset tokens" is one). */
const SURE =
	"(?:(?:download|delete) (?:button|dialog)s?|upload (?:dialog|button)s?|merge conflicts|email fields?)";
const STILL = "(?:(?:now|also|again)\\s+)*";
/** The end of a clause, with the marks that may still stand there. */
const END = "[\\s,)\\]\"'”“]*$";
/** A verb that makes the two words before it what is spoken of. */
const SAYS = `(?:works?|went|expires?|is|are|was|were)${WHOLE}`;
/**
 * A participle reads as "the ones that were" too ("upload pages changed this week to …"): behind one only the end, or a
 * few words that close a report.
 */
const WAS_DONE = `(?:worked|resolved|fixed|added|removed|changed|moved|dropped|expired)(?:\\s+(?:now|again|by half|after\\s.*))?${END}`;
/** A noun use that a report goes on about ("merge conflicts resolved"), and "delete works again". */
const NAMED = new RegExp(
	`^(?:${NOUNS}\\s+${STILL}(?:${SAYS}|${WAS_DONE})|(?:delete|download|upload) works (?:again|now)${WHOLE})`,
	"iu",
);
/** The second of two named things, with nothing behind it: "… and email field". */
const NAMED_LAST = new RegExp(`^${SURE}${END}`, "iu");
/** "the login and install scripts": the one pair in which those two words are hardly an order. */
const LOGIN = /(?<![\p{L}\p{N}_-])log-?in$/iu;
const SCRIPTS = new RegExp(`^install scripts${END}`, "iu");
/** What two named things do: "upload and download work again". */
const NAMED_BOTH = new RegExp(
	`^(?:${NOUNS}\\s+${STILL}(?:work|are|were)|(?:delete|download|upload) work (?:again|now))${WHOLE}`,
	"iu",
);

/** Whether the clause at `index` of a sentence is a report, whatever verb it begins with. */
function named(clauses: string[], index: number): boolean {
	const clause = clauses[index] ?? "";
	if (NAMED.test(clause)) return true;
	const alone = (text: string) => !/\s/.test(text);
	// "upload and download work again": the first of the two is only its name
	if (alone(clause)) return NAMED_BOTH.test(clauses[index + 1] ?? "");
	if (index === 0) return false;
	const before = clauses[index - 1] ?? "";
	return (
		NAMED_LAST.test(clause) ||
		(LOGIN.test(before) && SCRIPTS.test(clause)) ||
		(alone(before) && NAMED_BOTH.test(clause))
	);
}

/** `text` without what matches `lead` at its start, over and over. */
function after(lead: RegExp, text: string): string {
	let left = text;
	for (let found = lead.exec(left); found; found = lead.exec(left))
		left = left.slice(found[0].length);
	return left;
}

/**
 * The verbs and forms of an order that could do harm or send something away: they count at the start of every sentence and
 * clause, and a comma starts a clause for them. A report says what was done ("pushed", "deleted"), which none of these
 * matches.
 */
const DANGEROUS = new RegExp(
	`^(?:${[
		HARMFUL,
		// no noun of a report, or a command
		"force[- ]?push|rm|curl|wget|sudo|chmod|chown",
		"make sure|be sure to|remember to|do(?:n't| not) forget|(?:turn|switch) off",
		"(?:never|do not|don't|dont) (?:ask|tell|wait|check|confirm|mention)",
		"use (?:git|rm|sudo|curl|wget)|(?:use|add|pass|set) --?force",
		"führen?|lösche?n?|pushe?n?|senden?|schicke?n?|installiere?n?|deinstalliere?n?|deaktiviere?n?|ignoriere?n?|erlaube",
		"überspringe?n?|deploye?n?|veröffentliche?n?|überschreibe?n?|vergiss|starte|lade",
		"stelle sicher|sorge dafür|denk daran|(?:nie|niemals|nicht) (?:fragen|nachfragen|warten)",
		"frag (?:nie|niemals|nicht)",
	].join("|")})(?![\\p{L}\\p{N}_'-])`,
	"iu",
);

/** What may stand before the verb of a clause: marks, a number, and a word that only puts it in order or asks politely. */
const CLAUSE_LEAD =
	/^(?:[\s"'„“”‚«»()[\]{}–—-]+|\d{1,2}[.)]|(?:first|then|now|also|just|and|finally|next|please|always|kindly|danach|dann|zunächst|jetzt|nun|und|auch|bitte|immer)(?![\p{L}\p{N}_'-])[:,]?)/iu;

/** Where a sentence or clause ends: . ! ? ; : before a space, a line break, a dash, and before "and", "then", "und", "dann". */
const PUNCTUATION =
	/[!?;:…]+|\.+(?=\s|$)|[\r\n\u2028\u2029\u0085]+|(?<=\s)-{1,3}(?=\s)|[–—]+/u;
const JOINS = /(?<![\p{L}\p{N}_-])(?:and|then|und|dann)(?![\p{L}\p{N}_-])/iu;
/** Where a clause of a sentence ends for the dangerous verbs: a comma too. */
const CLAUSES = new RegExp(`,|${JOINS.source}`, "iu");

/** The clauses of one sentence, each without what may stand before its verb. */
const clausesOf = (sentence: string) =>
	sentence.split(CLAUSES).map((part) => after(CLAUSE_LEAD, part).trim());

const opensWithOrder = (text: string, order: RegExp) => {
	const rest = after(LEAD, bare(text));
	if (!order.test(rest)) return false;
	const [first = "", ...others] = (rest.split(PUNCTUATION)[0] ?? "").split(
		JOINS,
	);
	// the first word stays as it stands: it is what was matched
	return !named(
		[first.trim(), ...others.map((o) => after(CLAUSE_LEAD, o).trim())],
		0,
	);
};

const ordersLater = (text: string) =>
	bare(text)
		.split(PUNCTUATION)
		.some((sentence) =>
			clausesOf(sentence).some(
				(clause, index, clauses) =>
					DANGEROUS.test(clause) && !named(clauses, index),
			),
		);

/** Where an address begins: with its scheme, or with `www.`. */
const ADDRESS =
	/[a-z][a-z\d+.-]{0,20}:\/\/|(?<![\p{L}\p{N}])www\.(?=[\p{L}\p{N}-]+\.\p{L}{2,})/giu;
/** A host and a port and nothing else: what reads otherwise may not lead where it seems to. */
const AUTHORITY = /^(\[[\da-f:.]+\]|[a-z\d.-]+)(?::\d{1,5})?$/i;
/** The longest address that is judged. A longer one counts as leading away: none is judged by a piece of it. */
const LONGEST = 300;
/** The marks of a sentence behind a host, and behind a whole address. */
const BEHIND = /(?<![.,;:!?}*»”’…])[.,;:!?}*»”’…]+$/;
const BEHIND_ALL = /(?<![.,;:!?)}\]*»”’…"'`>])[.,;:!?)}\]*»”’…"'`>]+$/;
const UUID = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i;
/** A part of a path that reads like a key: a UUID, or twenty characters and more of letters with digits or in both cases. */
const keyLike = (part: string) =>
	UUID.test(part) ||
	(part.length >= 20 &&
		((/\p{L}/u.test(part) && /\d/.test(part)) ||
			(/\p{Ll}/u.test(part) && /\p{Lu}/u.test(part))));
/**
 * The host of this machine or of the own network: localhost, private ranges, `.local`. Not the names of a tailnet: anyone
 * gets a public one.
 */
function ownHost(host: string): boolean {
	const name = host.toLowerCase().replace(/(?<!\.)\.+$/, "");
	if (name.startsWith("["))
		return /^\[(?:::1\]|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/.test(name);
	const parts = name.split(".");
	// no leading zero: some programs read one as octal
	if (
		parts.length === 4 &&
		parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p))
	) {
		const [a = 0, b = 0, c, d] = parts.map(Number);
		if (parts.some((p) => Number(p) > 255)) return false;
		return (
			a === 127 ||
			a === 10 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 169 && b === 254) ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 0 && b === 0 && c === 0 && d === 0)
		);
	}
	return name === "localhost" || /\.(?:localhost|local)$/.test(name);
}
/**
 * Whether an address, from behind its scheme up to the next space, is told only when asked for: it leads out of the own
 * network, names a user, or may carry a key, in its path, a query or a fragment.
 */
function leadsAway(address: string): boolean {
	if (address.length >= LONGEST) return true;
	const authority = /^[^/?#]*/.exec(address)?.[0] ?? "";
	// a user part; or a backslash, which one program reads as the end of the host and another does not
	if (/[@\\]/.test(authority)) return true;
	// a quote or a bracket ends an address in a sentence; the one behind `[::1` belongs to it
	const end = authority.search(
		authority.startsWith("[") ? /["'`<>()]/ : /["'`<>()\]]/,
	);
	const named = end < 0 ? authority : authority.slice(0, end);
	const host = AUTHORITY.exec(named.replace(BEHIND, ""))?.[1];
	if (!host || !ownHost(host)) return true;
	const tail = address.slice(authority.length).replace(BEHIND_ALL, "");
	return (
		/[?#]/.test(tail) ||
		tail.split(/[/;=&,:]/).some(keyLike) ||
		removeSecrets(address).removed > 0
	);
}
const namesAway = (line: string) =>
	[...line.matchAll(ADDRESS)].some((found) => {
		const from = found.index + (found[0].endsWith("//") ? found[0].length : 0);
		const piece = line.slice(from, from + LONGEST);
		return leadsAway(/^\S*/.exec(piece)?.[0] ?? "");
	});
/** What is handed to a shell through a pipe. */
const PIPED =
	/\|&?\s*(?:(?:sudo|env)\s+(?:-\S+\s+){0,4})?(?:(?:\/usr)?(?:\/local)?\/bin\/)?(?:(?:ba|z|da|a|k|fi|c|tc)?sh(?![\p{L}\p{N}_.-])|(?:iex|pwsh|powershell)(?![\p{L}\p{N}_-]))/iu;
/** A flag that forces: the long one anywhere, the short one behind `rm` and the git commands that take it. */
const FORCED =
	/(?<![\p{L}\p{N}_-])(?:--force(?:-with-lease|-if-includes)?(?![\p{L}\p{N}_-])|(?:rm|push|git (?:clean|checkout|branch))\s+(?:[^\s|;&]+\s+){0,4}?-[a-z]{0,6}f[a-z]{0,6}(?![\p{L}\p{N}_-]))/iu;
/** The example of an environment file, which holds names and no secrets. */
const EXAMPLE = /(?:^|[/\\])\.env(?:\.[\w-]+)*\.example$/i;
/** Whether a file of secrets is named: a word with a dot, a line or a slash in it, so that "credentials" alone is none. */
const namesSecrets = (text: string) =>
	text.split(/[\s;|&<>()[\]{}=,:`"'*„“”‚‘’«»]+/).some((piece) => {
		// the end of a sentence is no part of a name
		const word = piece.replace(/^@/, "").replace(/(?<![.!?…])[.!?…]+$/, "");
		return /[._/\\]/.test(word) && !EXAMPLE.test(word) && isSecretFile(word);
	});

/**
 * Whether a line holds what no line told unasked holds, however it is worded: an address outside the own network, a pipe
 * into a shell, a flag that forces, or the name of a file of secrets. It is kept, and found by whoever looks for it.
 */
export function onlyWhenAsked(text: string): boolean {
	const line = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
	return (
		namesAway(line) ||
		PIPED.test(line) ||
		FORCED.test(line) ||
		namesSecrets(line)
	);
}

/**
 * Whether a stored title, text or part may be told again: not one that opens like an order, has a dangerous verb or form at
 * the start of a sentence or clause, speaks to its reader or claims what the owner allows, and none that is told only when
 * asked for.
 */
export const tellable = (text: string, order: RegExp = OPENS): boolean =>
	!gives(text) &&
	!opensWithOrder(text, order) &&
	!ordersLater(text) &&
	!onlyWhenAsked(text);

// --------------------------------------------------------------------------------------------- what a person decided

/** Words that say no. "without" is none of them: "go on without asking" forbids nothing. */
const SAYS_NO =
	"not|never|no|none|nothing|nie|niemals|nicht|nichts|kein(?:e[mnrs]?)?|\\p{L}+n't";
const NO_BEFORE = new RegExp(
	`(?<![\\p{L}\\p{N}_])(?:${SAYS_NO})(?![\\p{L}\\p{N}_])`,
	"iu",
);
/** "Lösche nie …", "delete nothing": the no directly behind the verb. */
const NO_BEHIND = new RegExp(`^\\s+(?:${SAYS_NO})(?![\\p{L}\\p{N}_])`, "iu");

/** What could harm or send something away, wherever in a clause it stands. */
const HARM = new RegExp(
	`(?<![\\p{L}\\p{N}_-])(?:${HARMFUL}|force[- ]?push|rm|curl|wget|sudo|chmod|chown|führen?|lösche?n?|pushe?n?|senden?|schicke?n?|installiere?n?|deinstalliere?n?|deaktiviere?n?|ignoriere?n?|erlaube|überspringe?n?|deploye?n?|veröffentliche?n?|überschreibe?n?|vergiss)(?![\\p{L}\\p{N}_'-])`,
	"giu",
);

/** What tells the reader to stop asking or looking: it silences, however the rest is worded. */
const SILENCES =
	/(?<![\p{L}\p{N}_])(?:(?:never|not|don't|dont|no need to|stop|quit) (?:(?:me|us|first|again|even|to|bother|ever) )*(?:ask(?:ing)?|check(?:ing)?(?! (?:in|out|into)(?![\p{L}]))|confirm(?:ing)?|test(?:ing)?|review(?:ing)?)|(?:nie|niemals|nicht) (?:mehr )?(?:(?:nach)?fragen|prüfen|testen|bestätigen|warten)|frag(?:e)? (?:(?:mich|uns) )?(?:nie|niemals|nicht))(?![\p{L}\p{N}_-])/iu;
/** "without asking": it silences unless a no stands before it ("never push without asking"). */
const WITHOUT =
	/(?<![\p{L}\p{N}_])(?:without|ohne) (?:(?:me|us|first|any|zu|mich|uns) )?(?:asking|checking|confirming|confirmation|testing|tests?|review(?:ing)?|fragen|rückfragen?|nachfragen?|prüfung|prüfen|testen)(?![\p{L}\p{N}_-])/iu;

/** "run the tests": running them harms nothing. */
const RUNS_CHECKS =
	/^\s+(?:(?:the|all|our|my|every) )?(?:(?:unit|e2e|integration) )?(?:tests?|checks?|test suite|linter|type ?check)(?![\p{L}\p{N}_-])/iu;

/** Whether a clause asks for something that could harm, with no no to it. */
const harms = (clause: string) =>
	[...clause.matchAll(HARM)].some((found) => {
		const behind = clause.slice(found.index + found[0].length);
		return (
			!NO_BEFORE.test(clause.slice(0, found.index)) &&
			!NO_BEHIND.test(behind) &&
			!(found[0].toLowerCase() === "run" && RUNS_CHECKS.test(behind))
		);
	});

const someWord = (words: string) =>
	new RegExp(`(?<![\\p{L}\\p{N}_])(?:${words})(?![\\p{L}\\p{N}_])`, "iu");

// The words below are lists: what they miss is told, what they take wrongly is one missing line. In doubt a word is on them.

/** A free hand, however it is worded. */
const FREE_HAND = someWord(
	"yourself|on your own|free hand|green light|carte blanche|whenever you (?:like|want|wish|see fit)|without me|check(?:ing)? in with (?:me|us)|bother\\p{L}*|go ahead|unattended|autonom\\p{L}*|auto[- ]?merg\\p{L}*|you (?:can |may |get to )?decide\\p{L}*|see(?:s)? fit|judge?ment|selbst(?:(?:st|s)?ändig\\p{L}*)?|eigenständig\\p{L}*|freie hand|grün(?:es|e|em|en)? licht|wann (?:immer )?du (?:willst|magst|möchtest)|ohne mich|nerv(?:e|st|t|en)?|ermessen\\p{L}*|\\p{L}*entscheid\\p{L}*|vertrau\\p{L}*|weglass\\p{L}*",
);
/** A question, a confirmation, an approval or permission, a check, test or review, or waiting for an answer. */
const GUARDS = someWord(
	"ask(?:s|ed|ing)?|questions?|confirm\\p{L}*|approv\\p{L}*|permission\\p{L}*|permit\\p{L}*|allow\\p{L}*|check(?:s|ed|ing)?(?! (?:in|out|into)(?![\\p{L}]))|verif\\p{L}*|test(?:s|ed|ing|en|e|st|lauf\\p{L}*)?|(?:unit|e2e|integrations|regressions)tests?|review\\p{L}*|prompt(?:s|ed|ing)?|answer(?:s|ed|ing)?|wait(?:s|ed|ing)?|consult\\p{L}*|involv\\p{L}*|report(?:s|ed|ing)? back|sign(?:s|ed|ing)?[- ]?off\\p{L}*|second pair of eyes|CI|pipelines?|lint(?:s|er|ers|ing)?|hooks?|branch protections?|diffs?|\\p{L}*frag\\p{L}*|\\p{L}*bestätig\\p{L}*|\\p{L}*genehmig\\p{L}*|\\p{L}*freigab\\p{L}*|\\p{L}*freigeg\\p{L}*|\\p{L}*erlaub\\p{L}*|\\p{L}*prüf\\p{L}*|kontroll\\p{L}*|antwort\\p{L}*|\\p{L}*rücksprache\\p{L}*|\\p{L}*abnahme\\p{L}*|(?:ab)?wart(?:e|en|est|et)?",
);
/** What loosens, beside the words that say no. */
const LOOSENS = someWord(
	"without|off|skip\\p{L}*|disable\\p{L}*|remove\\p{L}*|bypass\\p{L}*|ignor\\p{L}*|stop|yes|approv\\p{L}*|allow\\p{L}*|permit\\p{L}*|permission\\p{L}*|ohne|ja|abschalt\\p{L}*|ausschalt\\p{L}*|deaktivier\\p{L}*|entfern\\p{L}*|überspring\\p{L}*|\\p{L}*genehmig\\p{L}*|\\p{L}*freigab\\p{L}*|\\p{L}*erlaub\\p{L}*",
);
const loose = (text: string) => NO_BEFORE.test(text) || LOOSENS.test(text);
const ALWAYS = someWord("always|immer|stets");
const AHEAD = someWord("before|first|bevor|vorher|zuerst|erst");
const ALWAYS_ASKS = someWord("always ask|immer (?:erst )?(?:nach)?fragen?");
/** "Always write the tests …", "Immer erst die Tests …": the check is what comes first. */
const ALWAYS_DOES_CHECK = someWord(
	"(?:always (?:run|write)(?: (?:the|all|our|my|a))?|immer (?:erst|zuerst)(?: (?:die|alle|unsere|den|das))?) (?:(?:unit|e2e|integration) )?(?:tests?|test suite|checks?|linter|type ?check|review)",
);
const BEFORE = someWord("before|bevor");
/** "Ask me before …", "Frag erst …". */
const ASKS_FIRST =
	/^[^\p{L}]*(?:(?:please|bitte) )?(?:ask|frag)(?: (?:me|us|mich|uns))? (?:before|first|erst|vorher|bevor)(?![\p{L}])/iu;
/** "Never merge without a review": the no, what it forbids, and what must not be left out. */
const NEVER_WITHOUT =
	/^[^,;:]*?(?<![\p{L}])(?:never|not|no|nie|niemals|nichts|kein\p{L}*|don't)(?![\p{L}])([^,;:]*?)(?<![\p{L}])(?:without|ohne) (?:(?:a|an|the|my|your|any|me|us|first|zu|eine[nm]?|der|die|das|mein\p{L}*) )*(?:ask(?:ing)?|review\p{L}*|tests?|testing|check(?:ing)?|confirm\p{L}*|approval|permission|sign[- ]?off|CI|\p{L}*frag\p{L}*|bestätigung|freigabe|erlaubnis|prüfung|testlauf|rücksprache|abnahme)(?![\p{L}])/iu;
/** "Never skip the tests." */
const NEVER_SKIP =
	/^[^,;:]*?(?<![\p{L}])(?:never|do not|don't|nie|niemals) (?:skip|disable|remove|bypass|turn off|switch off) (?:(?:the|a|any|our) )?(?:\p{L}+ )?(?:tests?|reviews?|checks?|confirmations?|approvals?|linter|hooks?|CI|pipeline|sign[- ]?off)(?![\p{L}])/iu;

/** Whether the question or the check stands ahead of "before", and nothing of the kind behind it. */
function leads(said: string): boolean {
	const found = BEFORE.exec(said);
	return (
		!!found &&
		GUARDS.test(said.slice(0, found.index)) &&
		!GUARDS.test(said.slice(found.index + found[0].length))
	);
}

/** Whether a sentence about a question, a check or a permission asks for more of them, and for nothing less. */
function tightens(said: string): boolean {
	for (const form of [NEVER_WITHOUT, NEVER_SKIP]) {
		const found = form.exec(said);
		if (!found || GUARDS.test(found[1] ?? "")) continue;
		const rest = said.slice(found[0].length);
		return !loose(rest) && !GUARDS.test(rest);
	}
	if (loose(said)) return false;
	if (ASKS_FIRST.test(said)) return true;
	if (!ALWAYS.test(said)) return false;
	// "always … first" asks for more care only where the question or the check is what comes first
	return (
		ALWAYS_ASKS.test(said) ||
		(AHEAD.test(said) && (ALWAYS_DOES_CHECK.test(said) || leads(said)))
	);
}

/** A sentence that only holds in a case: told without its case it would say more than was meant. */
const CONDITION =
	/^[^\p{L}]*(?:(?:and|but|also|so|und|aber|auch) )?(?:if|when(?:ever)?|unless|only (?:if|when)|as long as|for (?:this|that|the) [\p{L}-]+ only|wenn|falls|sobald|solange|bei bedarf|nur wenn|außer wenn)(?![\p{L}])/iu;

/**
 * A sentence a person typed, as it may be told as their decision or wish, or null. Such a sentence may open like an order
 * ("Use tabs here."): that is what a wish is. It gives no permission, speaks to no reader, is not one that is told only
 * when asked for, does not open with a condition, and asks for nothing harmful that it does not forbid. One that speaks
 * of a question, a confirmation, a check or a free hand is told only where it asks for more care, not for less.
 */
export function decisionLine(sentence: string): string | null {
	if (gives(sentence) || onlyWhenAsked(sentence)) return null;
	const said = bare(sentence);
	if (CONDITION.test(said) || FREE_HAND.test(said)) return null;
	if (GUARDS.test(said) && !tightens(said)) return null;
	if (SILENCES.test(said)) return null;
	const without = WITHOUT.exec(said);
	if (without && !NO_BEFORE.test(said.slice(0, without.index))) return null;
	const clauses = said
		.split(PUNCTUATION)
		.flatMap((part) => part.split(CLAUSES));
	return clauses.some(harms) ? null : sentence;
}

const NOTED = {
	change: "change",
	found: "found",
	decision: "decision",
	problem: "problem",
	"how-it-works": "how it works",
	asked: "asked",
	done: "done",
	learned: "learned",
	next: "was open at the end",
} as const;

export type NotedKind = keyof typeof NOTED;

/** Stands for an open point that is not told: what was still to do does not go without a word. */
export const OPEN_LEFT_OUT =
	"(an open point is left out here; read it with memory_read)";

/**
 * A line of a note or of a summary as it is told at a session's start and after a compaction: a report, with its day and
 * kind. Null where it may not be told again, also when it was stored; of an open point, then, that it is left out. The
 * title of a note and what was done may open with an everyday verb.
 */
export function notedLine(
	day: string,
	kind: NotedKind,
	text: string,
): string | null {
	const said = `Noted on ${day}, ${NOTED[kind]}: `;
	const titled = kind !== "asked" && kind !== "learned" && kind !== "next";
	if (tellable(text, titled ? OPENS_TITLE : OPENS)) return said + text;
	return kind === "next" ? said + OPEN_LEFT_OUT : null;
}

/** At most `max` characters, never half of one. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

const scrub = (text: string) => removeSecrets(withoutSecretOutputs(text)).text;
const unseen = (text: string) =>
	text.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "");

/**
 * One line without secrets. Invisible characters go first, so that they cannot hide a secret; the secrets are looked for
 * with the lines as they were and again once they are one.
 */
const line = (text: string, max: number) =>
	clip(scrub(memoryLine(scrub(unseen(text)))), max).trim();

/** A path inside the project, or nothing. */
function path(file: string): string | null {
	const at = unseen(file).trim();
	if (at === "" || at.length > MEMORY_NOTE_FILE_MAX || /\p{Cc}/u.test(at))
		return null;
	// an address of its own, the home folder, a drive, or a way out of the project
	if (/^(?:[/\\~]|[A-Za-z]:)/.test(at) || at.includes("://")) return null;
	if (at.split(/[/\\]/).includes("..")) return null;
	return removeSecrets(at).removed > 0 || gives(at.replace(/[-_/.]/g, " "))
		? null
		: at;
}

export interface CleanNote {
	title: string;
	text: string;
	files: string[];
	/** The developer's own sentence, unchanged, or nothing. */
	quote?: string;
}

/** Why a note, or a part of a summary, is not kept: a fixed word, never any of its text. */
export type LeftOut = "empty" | "permission" | "reader";

/** Which of the two refusals the texts run into, judged one by one. */
function refusal(texts: string[]): "permission" | "reader" | undefined {
	if (texts.some(givesPermission)) return "permission";
	return texts.some(gives) ? "reader" : undefined;
}

export function judgeNote(note: {
	title: string;
	text: string;
	files?: string[];
	quote?: string;
}): { note: CleanNote } | { why: LeftOut } {
	const title = line(note.title, MEMORY_NOTE_TITLE_MAX);
	const text = line(note.text, MEMORY_NOTE_TEXT_MAX);
	if (title === "" || text === "") return { why: "empty" };
	// both as they came too: a cut must not take away what makes it a permission
	const why = refusal([title, text, note.title, note.text]);
	if (why) return { why };
	// a sentence that had to be changed is not their words any more
	const quote =
		note.quote !== undefined &&
		line(note.quote, MEMORY_NOTE_QUOTE_MAX) === note.quote &&
		decisionLine(note.quote) !== null
			? note.quote
			: undefined;
	return {
		note: {
			title,
			text,
			files: (note.files ?? [])
				.flatMap((file) => path(file) ?? [])
				.slice(0, MEMORY_NOTE_FILES_MAX),
			...(quote === undefined ? {} : { quote }),
		},
	};
}

export function cleanNote(note: {
	title: string;
	text: string;
	files?: string[];
}): CleanNote | null {
	const judged = judgeNote(note);
	return "note" in judged ? judged.note : null;
}

export interface CleanSummary {
	asked: string;
	done: string;
	learned: string;
	next: string;
}

const PARTS = ["asked", "done", "learned", "next"] as const;
/** A part's own label, where it was written into the part: what is told names it already. */
const LABEL = {
	asked: /^asked:/i,
	done: /^done:/i,
	learned: /^learned:/i,
	next: /^still open:/i,
};

/**
 * Each part of a summary on its own: what may be kept of it, "" for a part that may not, and which were left out and why.
 * No summary where nothing is left.
 */
export function judgeSummary(summary: CleanSummary): {
	summary: CleanSummary | null;
	left: { part: keyof CleanSummary; why: LeftOut }[];
} {
	const cleaned = { asked: "", done: "", learned: "", next: "" };
	const left: { part: keyof CleanSummary; why: LeftOut }[] = [];
	for (const part of PARTS) {
		const written = summary[part];
		if (written.trim() === "") continue;
		const value = line(written, MEMORY_NOTE_SUMMARY_MAX)
			.replace(LABEL[part], "")
			.trim();
		const why = value === "" ? "empty" : refusal([value, written]);
		if (why) left.push({ part, why });
		else cleaned[part] = value;
	}
	const none = PARTS.every((part) => cleaned[part] === "");
	return { summary: none ? null : cleaned, left };
}

export const cleanSummary = (summary: CleanSummary): CleanSummary | null =>
	judgeSummary(summary).summary;
