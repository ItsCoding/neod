import { NodeApi } from "platejs";
// The headings of the page: as a block in it, and on a wide screen at its side.
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useEditorSelector,
} from "platejs/react";

import { type Heading, headingsOf, reveal } from "../reveal";
import "./text.css";

/** The headings, drawn again only when one of them changes. */
function useHeadings(): Heading[] {
	return useEditorSelector(headingsOf, [], {
		equalityFn: (a, b) => JSON.stringify(a) === JSON.stringify(b),
	});
}

function HeadingList({
	headings,
	label,
	className,
	title,
}: {
	headings: Heading[];
	label: string;
	className: string;
	title?: string;
}) {
	const editor = useEditorRef();
	const top = Math.min(...headings.map((h) => h.level));
	return (
		<nav aria-label={label} className={className}>
			{title ? <p className="nt-toc-title">{title}</p> : null}
			<ul>
				{headings.map((heading) => (
					<li key={heading.path.join()}>
						<button
							className="nt-toc-entry"
							onClick={() => reveal(editor, heading.path)}
							// the cursor stays where it is
							onMouseDown={(event) => event.preventDefault()}
							style={{ paddingLeft: 10 + (heading.level - top) * 14 }}
							type="button"
						>
							{heading.text || "Untitled heading"}
						</button>
					</li>
				))}
			</ul>
		</nav>
	);
}

export function ContentsElement(props: PlateElementProps) {
	const headings = useHeadings();
	// Nothing is typed into it; what is in it anyway (another program's doing) is not kept from being seen.
	const own = NodeApi.string(props.element);
	return (
		<PlateElement
			{...props}
			attributes={{
				...props.attributes,
				"data-plate-open-context-menu": true,
			}}
			className="my-1.5"
		>
			<div className="select-none" contentEditable={false}>
				{headings.length > 0 ? (
					<HeadingList
						className="nt-toc"
						headings={headings}
						label="Table of contents"
					/>
				) : (
					<nav aria-label="Table of contents" className="nt-toc">
						<p className="nt-toc-empty">
							Headings of this page are listed here.
						</p>
					</nav>
				)}
				{own ? <p>{own}</p> : null}
			</div>
			{props.children}
		</PlateElement>
	);
}

/** Beside the text, where there is room for it (see text.css). */
export function Outline() {
	const headings = useHeadings();
	if (headings.length < 2) return null;
	return (
		<div className="nt-outline-anchor">
			<HeadingList
				className="nt-outline"
				headings={headings}
				label="On this page"
				title="On this page"
			/>
		</div>
	);
}
