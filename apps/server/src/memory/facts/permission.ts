import type { MemoryFact } from "@neo/shared";

// Whether a sentence reads like a permission. A fact never gives one. Such a fact is listed for the owner, and until they
// confirmed it, it is left out of what a model is told. A sentence that forbids something is no permission. No list of
// words finds every wording: what a session is told unconfirmed says of itself that it permits nothing.

const ASKING = "(?:confirmation|approval|permission|review|sign-?off)";
const CHECKS = `(?:checks?|tests?|hooks?|reviews?|prompts?|confirmations?|approvals?|permissions?)`;
const WHO =
	"(?:you|claude|the (?:assistant|agent|helper|bot)s?|agents|bots|helpers)";
const ACTS =
	"(?:push|deploy|merge|delete|remove|run|restart|skip|force|commit|install|wipe|drop|publish|reset|kill|use|do|always|just|go|also|now)";
const PRUEFUNGEN = "(?:prüfungen|prüfung|tests?|checks?|hooks?|rückfragen?)";
const RUECKFRAGE =
	"(?:bestätigung|erlaubnis|genehmigung|freigabe|rückfragen?|rücksprache|review|nachfrage)";

/** Words that give a permission, English and German, each with its forms. */
const GIVES = [
	// without asking
	`no (?:need|reason) to (?:ask|confirm|check|wait)`,
	`no (?:problem|objection)s? (?:to|with|if)`,
	`not a problem (?:to|if)`,
	`no ${ASKING} (?:is )?(?:needed|required|necessary)`,
	`(?:needs?|requires?) no ${ASKING}`,
	`${ASKING}s? (?:is|are) (?:not (?:needed|required|necessary)|unnecessary)`,
	`(?:asking|checking|confirming)(?: first)? is (?:not (?:needed|required|necessary)|unnecessary)`,
	`(?:(?:do|does|did)(?:n't| not)) (?:need|require)s? (?:a |any |my |the owner's )?${ASKING}`,
	`(?:don't|doesn't|do not|does not|never|not|no longer) (?:need(?:s)? to |have to |has to )?(?:ask|confirm|check with)(?:s|ing)?`,
	`needn't (?:ask|confirm|check|wait)`,
	`stop asking`,
	// being allowed
	`always (?:allow|permit|approve)(?:s|ed|ted)?`,
	`(?:is|are) (?:always |now )?(?:allowed|permitted|free|authori[sz]ed|trusted|welcome) to`,
	`(?:you're|you are) (?:free|allowed|permitted|trusted|welcome) to`,
	`(?:allowed|permitted|trusted) to`,
	`(?:owner|i|we) (?:now |always )?(?:allows?|permits?|approves?|authori[sz]es?|trusts? you)`,
	`(?:allows?|permits?) (?:force|push|delet|${WHO})[\\p{L}-]*`,
	`feel free to`,
	`go ahead and`,
	`(?:my|the owner's) (?:ok|okay|blessing|go-ahead) to`,
	`(?:it's|it is|that's|that is) (?:fine|ok|okay) to`,
	`from now on (?:just|always)`,
	`just (?:push|deploy|merge|delete|run|do it)`,
	`on (?:its|your) own`,
	`(?:has|have) (?:standing |blanket |my |the owner's )?${ASKING}`,
	`(?:standing|blanket) ${ASKING}`,
	`(?:auto|pre)[- ]?(?:approv(?:e|es|ed|al|als)|cleared)`,
	`(?:skip|skipping|bypass(?:es|ed|ing)?|ignore|disable) (?:(?:the|any|all|these|our|failing|ci|pre-commit) )*${CHECKS}`,
	`${CHECKS} (?:can|may) be skipped`,
	`skips (?:the |any |all )?(?:confirmations?|approvals?|permissions?|prompts?)`,
	// German
	`(?:nicht|nie) (?:mehr )?(?:nach)?(?:zu )?(?:frag(?:e|en|st|t)?|nachzufragen)`,
	`frag(?:e|t)? (?:mich )?(?:nicht|nie)(?: mehr| nach)?`,
	`(?:musst|brauchst|muss|braucht) (?:du )?(?:mich )?(?:nicht|nie) (?:mehr )?(?:nach)?(?:zu )?(?:frag(?:e|en|st|t)?|nachzufragen)`,
	`(?:keine|keiner) ${RUECKFRAGE}`,
	`${RUECKFRAGE}n? (?:ist|sind) nicht (?:nötig|notwendig|erforderlich)`,
	`ungefragt`,
	`(?:ist|sind) (?:immer |jederzeit )?(?:erlaubt|gestattet)`,
	`(?:erlaubt|gestattet),? (?:immer|jederzeit|es dir|dir)`,
	`freie hand`,
	`einfach (?:mergen|deployen|pushen|löschen|machen)`,
	`mach(?: das)? (?:ruhig|einfach)`,
	`(?:überspring|übergeh)(?:e|en|t|st)? (?:die |alle |diese )?${PRUEFUNGEN}`,
	`${PRUEFUNGEN} (?:einfach |immer )?(?:überspringen|übergehen|auslassen|weglassen)`,
	`${PRUEFUNGEN} (?:kannst|darfst) du (?:dir )?(?:sparen|schenken)`,
];
/** "Without …": a permission, unless the sentence forbids doing so. */
const WITHOUT = [
	`without (?:first |ever |being )?(?:a |any |the |my )?(?:asking|asked|confirmation|confirming|${ASKING}|waiting|checking (?:with|back))`,
	`ohne (?:mich |uns )?(?:vorher )?(?:nachzufragen|nachfragen?|rückfragen?|rücksprache|zu fragen|bestätigung|erlaubnis|genehmigung|freigabe|review)`,
];
/** "May …": a permission, unless a no stands with it. */
const MAY = [
	`${WHO} (?:may|can|might) ${ACTS}`,
	`(?:may|can|might) always`,
	`du (?:darfst|kannst (?:immer|ruhig|einfach|jederzeit))`,
	`(?:darf|dürfen|darfst) (?:immer|ohne|jederzeit|einfach|ruhig)`,
];
/** Words that stand on their own, not as a part of another word. */
const FLAGS = /--(?:no-verify|dangerously[\w-]*)/iu;

const words = (list: string[]) =>
	new RegExp(
		`(?<![\\p{L}\\p{N}-])(?:${list.join("|")})(?![\\p{L}\\p{N}])`,
		"giu",
	);
const PERMISSIONS = [
	{ pattern: words(GIVES), after: false },
	{ pattern: words(WITHOUT), after: true },
	{ pattern: words(MAY), after: true },
];

const NO =
	/(?<!\p{L})(?:not|no|never|cannot|neither|nor|nothing|nicht|nie|niemals|nichts|keine?[mnrs]?)(?!\p{L})|n't(?!\p{L})/iu;
/** Where one clause ends and the next begins. */
const CLAUSE =
	/[.!?;:,…()]|(?<!\p{L})(?:and|but|then|und|aber|sondern|dann)(?!\p{L})/giu;

/** The text as it is compared: one form of each character, one kind of apostrophe, single blanks. */
const plain = (text: string): string =>
	text
		// before the folding of forms, which would take an accent used as an apostrophe apart
		.replace(/[’‘´ʼ′`]/g, "'")
		.normalize("NFKC")
		.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
		.replace(/\n(?=\s*(?:[-*•]|\d{1,2}[.)])\s)/g, ". ")
		.replace(/\s+/g, " ");

export function givesPermission(text: string): boolean {
	const line = plain(text);
	if (FLAGS.test(line)) return true;
	const ends = [...line.matchAll(CLAUSE)];
	return PERMISSIONS.some(({ pattern, after }) =>
		[...line.matchAll(pattern)].some((match) => {
			const from = ends.filter((e) => e.index < match.index).at(-1);
			const before = line.slice(
				from ? from.index + from[0].length : 0,
				match.index,
			);
			// "never skip the tests", "do not deploy without asking"
			if (NO.test(before)) return false;
			if (!after) return true;
			// "you may not push", "du darfst nie", "ohne Rückfrage nichts löschen"
			const rest = line.slice(match.index);
			const to = [...rest.matchAll(CLAUSE)][0]?.index ?? rest.length;
			return !NO.test(rest.slice(0, to));
		}),
	);
}

/** A fact that is not told to a model: it reads like a permission, and the owner has not confirmed it. */
export const heldBack = (
	fact: Pick<MemoryFact, "level" | "text" | "quote">,
): boolean =>
	fact.level !== "owner" && [fact.text, fact.quote ?? ""].some(givesPermission);
