// The sources an answer cites (web access spec 4.3): small numbered links with the source's domain. The server stores one
// `source-url` part for each page the answer cited (not for each page a search found). Everything here is text from the web:
// a link is drawn only for an https address, always with `rel="noopener noreferrer"`. An http address is shown as plain text with
// its domain: the owner is not led to a page that is not encrypted, and sees that it was cited.

export type Source = {
	url: string;
	title: string;
	domain: string;
	/** True for an https address: the only kind drawn as a link. */
	link: boolean;
};

type AnyPart = { type: string; [key: string]: unknown };

/** The host of an http or https address without `www.`, or null for anything else (such an address is not shown at all). */
export function domainOf(address: string): string | null {
	try {
		const url = new URL(address);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		return url.hostname.replace(/^www\./, "") || null;
	} catch {
		return null;
	}
}

/** The citations of a message's parts, in order and without a page twice. */
export function sourcesOf(parts: readonly AnyPart[]): Source[] {
	const seen = new Set<string>();
	const out: Source[] = [];
	for (const part of parts) {
		if (part.type !== "source-url" || typeof part.url !== "string") continue;
		const domain = domainOf(part.url);
		if (!domain || seen.has(part.url)) continue;
		seen.add(part.url);
		out.push({
			url: part.url,
			title: typeof part.title === "string" ? part.title : "",
			domain,
			link: new URL(part.url).protocol === "https:",
		});
	}
	return out;
}

export function Sources({ sources }: { sources: readonly Source[] }) {
	if (sources.length === 0) return null;
	return (
		<ol className="asst-src" aria-label="Sources">
			{sources.map((source, i) => (
				<li key={source.url}>
					{source.link ? (
						<a
							href={source.url}
							target="_blank"
							rel="noopener noreferrer"
							title={source.title || source.url}
						>
							<b>{i + 1}</b>
							<em>{source.domain}</em>
						</a>
					) : (
						<span
							className="asst-src-plain"
							title={`${source.title || source.url} (not https, so not a link)`}
						>
							<b>{i + 1}</b>
							<em>{source.domain}</em>
						</span>
					)}
				</li>
			))}
		</ol>
	);
}
