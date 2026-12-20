// A port of dpkg's version comparison (lib/dpkg/version.c: parseversion, verrevcmp, dpkg_version_compare). The real-host
// test checks it against `dpkg --compare-versions`; the table in fixtures/debver-table.txt was made with the real dpkg.
// It never throws: a text dpkg would refuse still gets an order (nothing here takes a decision on whether it is valid).

const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isAlpha = (c: number) =>
	(c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** The weight of a character in the non-digit part: `~` sorts before everything, even the end; letters before others. */
function order(c: number): number {
	if (Number.isNaN(c)) return 0; // the end of the text
	if (isDigit(c)) return 0;
	if (isAlpha(c)) return c;
	if (c === 0x7e) return -1; // ~
	return c + 256;
}

function verrevcmp(a: string, b: string): number {
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		let firstDiff = 0;
		while (
			(i < a.length && !isDigit(a.charCodeAt(i))) ||
			(j < b.length && !isDigit(b.charCodeAt(j)))
		) {
			const ac = order(a.charCodeAt(i));
			const bc = order(b.charCodeAt(j));
			if (ac !== bc) return ac - bc;
			i++;
			j++;
		}
		while (a.charCodeAt(i) === 0x30) i++;
		while (b.charCodeAt(j) === 0x30) j++;
		while (isDigit(a.charCodeAt(i)) && isDigit(b.charCodeAt(j))) {
			if (firstDiff === 0) firstDiff = a.charCodeAt(i) - b.charCodeAt(j);
			i++;
			j++;
		}
		if (isDigit(a.charCodeAt(i))) return 1;
		if (isDigit(b.charCodeAt(j))) return -1;
		if (firstDiff !== 0) return firstDiff;
	}
	return 0;
}

interface Parsed {
	epoch: string;
	version: string;
	revision: string;
}

function parse(text: string): Parsed {
	let rest = text.trim();
	let epoch = "0";
	const colon = rest.indexOf(":");
	if (colon > 0 && /^[0-9]+$/.test(rest.slice(0, colon))) {
		epoch = rest.slice(0, colon).replace(/^0+(?=\d)/, "");
		rest = rest.slice(colon + 1);
	}
	const dash = rest.lastIndexOf("-");
	if (dash >= 0)
		return {
			epoch,
			version: rest.slice(0, dash),
			revision: rest.slice(dash + 1),
		};
	return { epoch, version: rest, revision: "" };
}

/** Compares two numbers written as digit strings without leading zeros, of any length. */
function compareNumbers(a: string, b: string): number {
	if (a.length !== b.length) return a.length < b.length ? -1 : 1;
	return a < b ? -1 : a > b ? 1 : 0;
}

/** -1 when `a` is older than `b`, 0 when they are the same version, 1 when `a` is newer (dpkg's rules). */
export function compareDebianVersions(a: string, b: string): -1 | 0 | 1 {
	const x = parse(a);
	const y = parse(b);
	const epoch = compareNumbers(x.epoch, y.epoch);
	if (epoch !== 0) return epoch < 0 ? -1 : 1;
	const version = verrevcmp(x.version, y.version);
	if (version !== 0) return version < 0 ? -1 : 1;
	const revision = verrevcmp(x.revision, y.revision);
	return revision < 0 ? -1 : revision > 0 ? 1 : 0;
}
