/**
 * Matches a pathname against route patterns in TanStack syntax (`/machines/$name/$tab`). The page table uses it to
 * answer "which page is this href" without a router (window keys, titles, the launcher), so the answer has to agree
 * with the router: segment counts must be equal, and a static segment beats a `$param` (`/machines/library` is the
 * library, not a machine called "library").
 */
export type PathParams = Record<string, string>;

const segments = (path: string) => path.split("/").filter(Boolean);

/** The params when `pathname` fits `pattern`, else null. A segment that cannot be decoded does not match. */
export function matchPath(
	pattern: string,
	pathname: string,
): PathParams | null {
	const want = segments(pattern);
	const have = segments(pathname);
	if (want.length !== have.length) return null;
	const params: PathParams = {};
	for (const [i, part] of want.entries()) {
		const got = have[i] as string;
		if (part.startsWith("$")) {
			try {
				params[part.slice(1)] = decodeURIComponent(got);
			} catch {
				return null;
			}
		} else if (part !== got) {
			return null;
		}
	}
	return params;
}

/** Higher is more specific: compared segment by segment, the first static-versus-param difference decides. */
export function specificity(pattern: string): number[] {
	return segments(pattern).map((part) => (part.startsWith("$") ? 1 : 2));
}

function compare(a: number[], b: number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** The most specific pattern that fits, with its params; null when none does. */
export function bestMatch<T extends { path: string }>(
	candidates: readonly T[],
	pathname: string,
): { item: T; params: PathParams } | null {
	let best: { item: T; params: PathParams } | null = null;
	for (const item of candidates) {
		const params = matchPath(item.path, pathname);
		if (!params) continue;
		if (
			!best ||
			compare(specificity(item.path), specificity(best.item.path)) > 0
		) {
			best = { item, params };
		}
	}
	return best;
}
