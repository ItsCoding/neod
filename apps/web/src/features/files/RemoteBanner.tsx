import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PlaceBanner } from "./parts/PlaceBanner";
import { useTerminalCd } from "./terminal-bridge";

/**
 * Above the files of a machine (the remote view the Terminal's Files button opens): which machine these files are on, so they
 * are never taken for the host's, and the way back. With a session whose terminal this device controls it also offers to
 * change that terminal to the folder shown, which brings the Terminal forward.
 */
export function RemoteBanner({
	target,
	address,
	session,
	path,
	onBack,
}: {
	/** The machine's name. */
	target: string;
	/** Where the machine is on the network, when known. */
	address?: string;
	/** The terminal session the view was opened from. */
	session?: string;
	/** The folder shown. */
	path: string;
	/** Runs instead of going to the host's files at once (the page asks about unsaved text first). */
	onBack?: () => void;
}) {
	const go = useGo();
	const cd = useTerminalCd(session);
	return (
		<PlaceBanner
			label="Remote files"
			name={target}
			badge="Remote"
			address={address}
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
