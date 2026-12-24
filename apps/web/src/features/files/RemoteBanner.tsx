import type { Color } from "@neo/shared";
import { ColourDot } from "@/components/ColourDot";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PlaceBanner } from "./parts/PlaceBanner";
import { useFilesTarget, watchingMessage } from "./target";
import { useTerminalCd } from "./terminal-bridge";
import "@/components/box-chip.css";

/**
 * Above the files of a machine (the remote view the Terminal's Files button opens): which machine these files are on, so they
 * are never taken for the host's, and the way back. With a session whose terminal this device controls it also offers to
 * change that terminal to the folder shown, which brings the Terminal forward. A saved server has the same banner with its
 * colour in place of the icon.
 */
export function RemoteBanner({
	target,
	address,
	user,
	viewOnly = false,
	session,
	path,
	onBack,
	server,
	problem,
	colour,
	newTerminal,
	focus = false,
}: {
	/** For a machine: where "Open terminal" goes, offered where there is no session to take the folder to. */
	newTerminal?: string | undefined;
	/** The banner takes the focus when it appears: the button that led here is gone. */
	focus?: boolean;
	/** The machine's colour, when it has one. */
	colour?: Color | undefined;
	/** The machine's or the server's name. */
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
	/** Set for a saved server: its colour and ssh port. */
	server?: { colour: Color; port: number };
	/** What stands in the way since the files were opened (a short line, and the whole sentence on hover). */
	problem?: { line: string; text: string };
}) {
	const place = useFilesTarget();
	const go = useGo();
	const cd = useTerminalCd(session);
	// the port is said when it is not the usual one; an IPv6 address then goes in brackets
	const at =
		server && address && server.port !== 22
			? `${address.includes(":") ? `[${address}]` : address}:${server.port}`
			: address;
	const who = user && at ? `${user}@${at}` : (user ?? at);
	const how = server ? "over SFTP" : "machine";
	return (
		<PlaceBanner
			label="Remote files"
			mark={
				server ? (
					<i className="bx-dot" {...colourMark(server.colour)} />
				) : (
					<>
						<Icon name="monitor" size="sm" className="fb-remote-ico" />
						<ColourDot color={colour} />
					</>
				)
			}
			focus={focus}
			name={target}
			line={who ? `${who} · ${how}` : how}
			note={
				problem?.line ??
				(viewOnly
					? "View only: take the session over to change files"
					: undefined)
			}
			noteTitle={problem?.text ?? watchingMessage(place)}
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
			) : newTerminal ? (
				<Button size="sm" icon="terminal" onClick={() => go(newTerminal)}>
					Open terminal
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
