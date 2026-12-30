import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { BoxSwitch } from "@/components/BoxSwitch";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { type SettingsBox, useSettingsBox } from "./boxes/useSettingsBox";
import { SettingsHead } from "./SettingsHead";
import type { SectionId } from "./sections";
import "./settings.css";

/** The nearest box that scrolls: the window's main column, or the phone's screen. */
function scrollerOf(from: HTMLElement | null): HTMLElement | null {
	for (let el = from; el; el = el.parentElement)
		if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
	return null;
}

/** A page of Settings that is about one computer: the switch under the title (with a second box), then the page of the one chosen. */
export function BoxPage({
	section,
	path,
	address,
	children,
	after,
}: {
	section: SectionId;
	path: string;
	/** `?box=` of the address. */
	address: string | undefined;
	children: (box: SettingsBox) => ReactNode;
	/** What is about all computers together, below. */
	after?: ReactNode;
}) {
	const toast = useToast();
	const { box, gone, choices, choose } = useSettingsBox(path, address);
	useEffect(() => {
		if (!gone) return;
		toast("That box is not there any more", { kind: "info" });
		choose("local");
	}, [gone, choose, toast]);
	// the column keeps its place from the page before: "Show log" far down a list must not open the log's page in its middle
	const page = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const scroller = scrollerOf(page.current);
		if (scroller) scroller.scrollTop = 0;
	}, []);
	return (
		<div className="set" ref={page}>
			<SettingsHead current={section} />
			{choices.length > 0 && box ? (
				<div className="set-switch">
					<BoxSwitch boxes={choices} box={box.id} onChoose={choose} />
				</div>
			) : null}
			<div className="set-sections">
				{/* keyed: nothing typed or read for one computer is there when another is shown */}
				{box ? (
					<div className="set-sections" key={box.id}>
						{children(box)}
					</div>
				) : (
					<Skeleton lines={4} />
				)}
				{after}
			</div>
		</div>
	);
}
