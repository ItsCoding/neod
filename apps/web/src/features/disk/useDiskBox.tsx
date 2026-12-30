import { type BoxId, diskHref } from "@neo/shared";
import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { BoxSwitch } from "@/components/BoxSwitch";
import { NavLink } from "@/components/shell/nav";
import { AwayNotice } from "@/features/activity/AwayNotice";
import {
	type BoxAddresses,
	useAddressBox,
	useBoxInAddress,
} from "@/features/activity/box-address";
import { createBoxChoice } from "@/features/activity/box-choice";
import type { ShownBox } from "@/features/activity/box-context";
import { choicesOf, isUpdating } from "@/features/activity/box-state";
import { useShownBox } from "@/features/activity/useActivityBox";
import { useFeatures } from "@/lib/features";

// Which computer the Overview and the Space view are about. The Disk app has a choice of its own, kept while it is on the
// screen; the other sections are about this server (or, the drives, about all) and leave it alone.

export const diskChoice = createBoxChoice();

const DISK: BoxAddresses = {
	app: "disk",
	has: (tab) => !tab || tab === "space",
	choose: diskChoice.choose,
	home: "/disk",
};

export type DiskBox = ReturnType<typeof useShownBox>;

export function useDiskBox(address: string | undefined): DiskBox {
	const features = useFeatures();
	const on = features?.includes("activity") === true;
	const shown = useShownBox(diskChoice, {
		address: useAddressBox(address),
		// what a box says of its disks comes with its Activity: without that feature there is this server alone
		enabled: on,
		always: true,
	});
	const elsewhere = shown.asked !== "local";
	const box = {
		...shown,
		pending: shown.pending || (features === undefined && elsewhere),
		gone: shown.gone || (features !== undefined && !on && elsewhere),
	};
	useBoxInAddress(box, DISK);
	return box;
}

/** Whether the switch had the keyboard when its page was replaced by the one of the computer it chose. */
let hadFocus = false;

interface SwitchProps {
	shown: DiskBox;
	/** The same page of another computer. */
	hrefOf: (box: BoxId) => string;
}

/** The switch of the app, over the page of one computer. Without a second computer there is none. */
export function DiskBoxSwitch(props: SwitchProps) {
	return props.shown.boxes.length === 0 ? null : <Chips {...props} />;
}

function Chips({ shown, hrefOf }: SwitchProps) {
	const router = useRouter({ warn: false });
	const own = useRef<HTMLDivElement>(null);
	// A page is made anew for each computer, the switch with it: who chose with the keyboard goes on from the same chip.
	useLayoutEffect(() => {
		const node = own.current;
		if (hadFocus)
			node?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
		hadFocus = false;
		return () => {
			hadFocus = node?.contains(document.activeElement) ?? false;
		};
	}, []);
	return (
		<div ref={own} className="dsk-boxes">
			<BoxSwitch
				boxes={choicesOf(shown.boxes)}
				box={shown.box}
				onChoose={(next) => {
					diskChoice.choose(next);
					router?.history.replace(hrefOf(next));
				}}
			/>
		</div>
	);
}

/** Why a second computer cannot be scanned now, for a button that is off; undefined when it can. */
export function notScannable(view: ShownBox | null): string | undefined {
	if (!view || view.state === "live") return undefined;
	if (view.state === "away") return `${view.name} is offline.`;
	return isUpdating(view)
		? `${view.name} is being updated.`
		: `${view.name} runs another release of neod.`;
}

/** What stands in the place of a scan of a second computer that has none and cannot be scanned now. */
export const noScanYet = (view: ShownBox): string =>
	view.state === "away"
		? `No scan yet. It starts at night when ${view.name} is on.`
		: `No scan yet. It starts at night once ${view.name} runs the same release of neod as this server.`;

/** What is wrong with the computer shown, when something is, and how to go on. */
export function DiskAway({ view }: { view: ShownBox | null }) {
	return view && view.state !== "live" ? (
		<AwayNotice box={view} about="disk" />
	) : null;
}

/** The other computers that are being scanned: a line each, the progress is on their own page. */
export function OtherScans({
	others,
	shown,
}: {
	others: readonly BoxId[] | undefined;
	shown: DiskBox;
}) {
	const known = (others ?? []).flatMap(
		(id) => shown.boxes.find((b) => b.box === id) ?? [],
	);
	if (known.length === 0) return null;
	return (
		<p className="dim dsk-note" role="status">
			{known.map((b) => (
				<span key={b.box}>
					{b.name} is being scanned.{" "}
					<NavLink className="btn-link" href={boxHref(b.box)}>
						Show its scan
					</NavLink>{" "}
				</span>
			))}
		</p>
	);
}

/** The Overview of a computer. This server is named, or the one chosen last would be shown again. */
const boxHref = (box: BoxId): string =>
	box === "local" ? "/disk?box=local" : diskHref(undefined, undefined, box);
