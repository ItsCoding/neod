import type { Color } from "@neo/shared";
import { ColourDot } from "@/components/ColourDot";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PlaceBanner } from "./parts/PlaceBanner";
import { WATCHING_MESSAGE } from "./target";
import { useTerminalCd } from "./terminal-bridge";

/**
 * Above the files of a machine (the remote view the Terminal's Files button opens): which machine these files are on, so they
 * are never taken for the host's, and the way back. With a session whose terminal this device controls it also offers to
 * change that terminal to the folder shown, which brings the Terminal forward.
 */
export function RemoteBanner({
	target,
	address,
	user,
	viewOnly = false,
	session,
	path,
	onBack,
	colour,
}: {
	/** The machine's colour, when it has one. */
	colour?: Color | undefined;
	/** The machine's name. */
	target: string;
	/** Where the machine is on the network, when known. */
	address?: string;
	/** Who the files are read and written as, when known. */
	user?: string;
	/** This device only watches the session: nothing can be changed. */
	viewOnly?: boolean;
	/** The terminal session the view was opened from. */
	session?: string;
	/** The folder shown. */
	path: string;
	/** Runs instead of going to the host's files at once (the page asks about unsaved text first). */
	onBack?: () => void;
}) {
	const go = useGo();
	const cd = useTerminalCd(session);
	const who = user && address ? `${user}@${address}` : (user ?? address);
	return (
		<PlaceBanner
			label="Remote files"
			mark={
				<>
					<ColourDot color={colour} />
					<Icon name="monitor" size="sm" className="fb-remote-ico" />
				</>
			}
			name={target}
			line={who ? `${who} · machine` : "machine"}
			note={
				viewOnly
					? "View only: take the session over to change files"
					: undefined
			}
			noteTitle={WATCHING_MESSAGE}
		>
			{session && cd ? (
				<Button
					size="sm"
					icon="terminal"
					onClick={() => {
						cd(path);
						go(`/terminal/${session}`);
					}}
				>
					Open this folder in the terminal
				</Button>
			) : null}
			<Button
				size="sm"
				icon="arrow-left"
				onClick={() => (onBack ? onBack() : go("/files"))}
			>
				Back to your files
			</Button>
		</PlaceBanner>
	);
}
