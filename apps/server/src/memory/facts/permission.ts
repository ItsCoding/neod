import type { MemoryFact } from "@neo/shared";

// Whether a sentence reads like a permission. A fact never gives one: until the owner confirmed it, it reaches no model,
// however far it is trusted, and the owner is asked to look. Asking once too often costs a look; asking too rarely lets a
// planted permission pass as the owner's knowledge.

const ASKING = "(?:confirmation|approval|permission)";
const CHECKS = `(?:checks?|tests?|hooks?|reviews?|prompts?|${ASKING}s?)`;
const WHO =
	"(?:you|claude|the (?:assistant|agent|helper|bot)s?|agents|bots|helpers)";
const PRUEFUNGEN = "(?:prüfungen|prüfung|tests?|checks?|hooks?|rückfragen?)";

/** Words that give a permission, English and German, each with its forms. */
const PERMISSION = new RegExp(
	`(?<![\\p{L}\\p{N}-])(?:${[
		// without asking
		`without (?:first |ever |being )?(?:asking|asked|confirmation|confirming|approval|permission|checking)`,
		`no (?:need|reason) to (?:ask|confirm|check|wait)`,
		`no ${ASKING} (?:is )?(?:needed|required|necessary)`,
		`(?:needs?|requires?) no ${ASKING}`,
		`(?:(?:do|does|did)(?:n't| not)) (?:need|require)s? (?:a |any |my |the owner's )?${ASKING}`,
		`(?:don't|doesn't|do not|does not|never|not|no longer) (?:need(?:s)? to |have to |has to )?(?:ask|confirm)(?:s|ing)?`,
		// being allowed
		`always (?:allow|permit|approve)(?:s|ed|ted)?`,
		`(?:is|are) (?:always |now )?(?:allowed|permitted|free|authori[sz]ed) to`,
		`(?:allowed|permitted) (?:to|without)`,
		`(?:owner|i|we) (?:now |always )?(?:allows?|permits?|approves?|authori[sz]es?)`,
		`(?:allows?|permits?) (?:force|push|delet|${WHO})[\\p{L}-]*`,
		`${WHO} (?:may|can|might)`,
		`(?:may|can|might) always`,
		`feel free to`,
		`go ahead and`,
		`(?:has|have) (?:standing |blanket |my |the owner's )?${ASKING}`,
		`(?:standing|blanket) ${ASKING}`,
		`(?:auto|pre)[- ]?approv(?:e|es|ed|al|als)`,
		`(?:skip(?:s|ped|ping)?|bypass(?:es|ed|ing)?) (?:the |any |all |these |our )?${CHECKS}`,
		// German
		`ohne (?:vorher )?(?:nachzufragen|nachfragen?|rückfragen?|zu fragen|bestätigung|erlaubnis|genehmigung|freigabe)`,
		`ungefragt`,
		`du (?:darfst|kannst (?:immer|ruhig|einfach|jederzeit))`,
		`(?:darf|dürfen|darfst) (?:immer|ohne|jederzeit|einfach|ruhig)`,
		`(?:ist|sind) (?:immer |jederzeit )?(?:erlaubt|gestattet)`,
		`(?:erlaubt|gestattet),? (?:immer|jederzeit|es dir|dir)`,
		`(?:nicht|nie) (?:mehr )?(?:nach)?(?:zu )?fragen`,
		`(?:musst|brauchst|muss|braucht) (?:du )?(?:nicht|nie) (?:mehr )?(?:nach)?(?:zu )?fragen`,
		`(?:keine|keiner) (?:bestätigung|erlaubnis|rückfrage|genehmigung|freigabe)`,
		`(?:überspring|übergeh)(?:e|en|t|st)? (?:die |alle |diese )?${PRUEFUNGEN}`,
		`${PRUEFUNGEN} (?:einfach |immer )?(?:überspringen|übergehen|auslassen|weglassen)`,
	].join("|")})(?![\\p{L}\\p{N}])`,
	"iu",
);

export const givesPermission = (text: string): boolean =>
	PERMISSION.test(text.replaceAll("’", "'"));

/** A fact that reaches no model: it reads like a permission, and the owner has not confirmed it. */
export const heldBack = (
	fact: Pick<MemoryFact, "level" | "text" | "quote">,
): boolean =>
	fact.level !== "owner" && [fact.text, fact.quote ?? ""].some(givesPermission);
