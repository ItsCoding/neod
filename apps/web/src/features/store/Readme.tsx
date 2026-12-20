import { type ComponentProps, type ReactNode, useMemo, useState } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { safeHref } from "./store-model";

// A project's README on the details page. It is third-party text, fetched by the server. The page draws no HTML of it (the
// renderer's raw-HTML step is left out and `skipHtml` is set), no image (the server hands over the ones it kept, shown in the
// gallery), and a link only when it is an http(s) address; links open in a new tab without a referrer.

// `raw` is the step that would turn HTML in the text into elements: it is not in the list.
const { raw: _raw, ...SAFE_PLUGINS } = defaultRehypePlugins;

type HastNode = {
	type: string;
	tagName?: string;
	properties?: Record<string, unknown>;
	children?: HastNode[];
};

/**
 * Before the sanitizer: every link gets the address `safeHref` makes of it (a relative one is made absolute against the
 * repository's page), and a link that may not open loses its address and stays words. The default hardening step would drop
 * relative links, which a README is full of.
 */
const linksOf = (base: string | null) => () => (tree: HastNode) => {
	const walk = (node: HastNode) => {
		if (node.type === "element" && node.tagName === "a" && node.properties) {
			const href = safeHref(String(node.properties.href ?? ""), base);
			if (href) node.properties.href = href;
			else delete node.properties.href;
		}
		for (const child of node.children ?? []) walk(child);
	};
	walk(tree);
};

const Nothing = () => null;

function Link({
	href,
	children,
}: {
	href?: string | undefined;
	children?: ReactNode;
}) {
	// urlTransform has judged the address already; an empty one is a link that is not allowed: its words stay, as words
	if (!href) return <span>{children}</span>;
	return (
		<a href={href} target="_blank" rel="noopener noreferrer">
			{children}
		</a>
	);
}

/** The README as the page shows it. `base`: where the relative links of the README lead (the repository's page). */
export function ReadmeText({
	markdown,
	base,
}: {
	markdown: string;
	base: string | null;
}) {
	const plugins = useMemo(
		() => [linksOf(base), ...Object.values(SAFE_PLUGINS)],
		[base],
	);
	return (
		<Streamdown
			className="sto-readme"
			mode="static"
			controls={false}
			skipHtml
			rehypePlugins={plugins}
			linkSafety={{ enabled: false }}
			urlTransform={(url) => safeHref(url, base) ?? ""}
			components={
				{
					a: Link,
					img: Nothing,
					source: Nothing,
				} as unknown as ComponentProps<typeof Streamdown>["components"]
			}
		>
			{markdown}
		</Streamdown>
	);
}

/** The README's images, kept by the server, as small pictures; one opens larger. */
export function Gallery({
	images,
}: {
	images: { id: string; alt: string; src: string }[];
}) {
	const [open, setOpen] = useState<number | null>(null);
	if (images.length === 0) return null;
	const shown = open === null ? null : images[open];
	const step = (by: number) =>
		setOpen((at) =>
			at === null ? null : (at + by + images.length) % images.length,
		);
	return (
		<>
			<ul className="sto-gallery" aria-label="Pictures from the README">
				{images.map((image, at) => (
					<li key={image.id}>
						<button
							type="button"
							className="sto-shot"
							onClick={() => setOpen(at)}
							aria-label={`Open picture ${at + 1} of ${images.length}${image.alt ? `: ${image.alt}` : ""}`}
						>
							<img src={image.src} alt={image.alt} loading="lazy" />
						</button>
					</li>
				))}
			</ul>
			{shown ? (
				<Dialog
					open
					onOpenChange={(next) => {
						if (!next) setOpen(null);
					}}
					size="xl"
					title={shown.alt || `Picture ${open === null ? 1 : open + 1}`}
					subtitle={`${(open ?? 0) + 1} of ${images.length}`}
					footer={
						images.length > 1 ? (
							<>
								<Button onClick={() => step(-1)}>Previous</Button>
								<Button onClick={() => step(1)}>Next</Button>
							</>
						) : undefined
					}
				>
					<img className="sto-big" src={shown.src} alt={shown.alt} />
				</Dialog>
			) : null}
		</>
	);
}
