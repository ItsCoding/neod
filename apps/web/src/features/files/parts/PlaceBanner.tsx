import { type ReactNode, useEffect, useRef, useState } from "react";
import "../files.css";

/**
 * Above the files of a place that is not this server: what it is, its name and address, and the ways on from there. There is
 * one of these above such files, never two.
 */
export function PlaceBanner({
	label,
	mark,
	name,
	line,
	note,
	noteTitle,
	focus = false,
	children,
}: {
	/** It takes the focus when it appears (the button that led here is gone). */
	focus?: boolean;
	/** What a screen reader calls the banner. */
	label: string;
	/** What kind of place it is, before the name: an icon or a colour dot. */
	mark: ReactNode;
	name: string;
	/** The address line under the name. */
	line: string;
	/** What limits this device here (a third line), and more about it on hover. */
	note?: string;
	noteTitle?: string;
	/** The buttons, at the end. */
	children?: ReactNode;
}) {
	const section = useRef<HTMLElement>(null);
	// a banner that was given the focus stays able to hold it, also once it is not asked to take it any more
	const [given] = useState(focus);
	useEffect(() => {
		if (focus) section.current?.focus();
	}, [focus]);
	return (
		<section
			ref={section}
			className="fb-remote"
			aria-label={label}
			tabIndex={focus || given ? -1 : undefined}
		>
			{mark}
			<span className="fb-remote-text">
				<b className="fb-remote-name">{name}</b>
				<span className="fb-remote-addr" title={line}>
					{line}
				</span>
				{note ? (
					<span className="fb-remote-note" role="status" title={noteTitle}>
						{note}
					</span>
				) : null}
			</span>
			<span className="fb-remote-acts">{children}</span>
		</section>
	);
}
