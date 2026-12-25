import type { ClaudeProbe, TerminalRole } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Menu } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { ClaudeStateChip } from "@/features/claude-view/ClaudeStateChip";
import { ViewToggle } from "@/features/claude-view/ViewToggle";
import type { ViewChoice } from "@/features/claude-view/view-choice";
import { AttachButton } from "./AttachButton";
import { RENDERER_OPTIONS, type RendererMode } from "./renderer";
import { useTerminalWindow } from "./useTerminalWindow";
import { VsCodeMenu } from "./VsCodeMenu";
import { FONT_MAX, FONT_MIN, SCHEME_OPTIONS, type SchemeId } from "./xterm";

/** Font size, colour scheme, history, take over or step down, and detach. */
export function Toolbar({
	sessionId,
	role,
	live,
	fontSize,
	scheme,
	onFontSize,
	onScheme,
	renderer,
	onRenderer,
	onTakeover,
	onStepDown,
	onDetach,
	filesAvailable = true,
	filesTip,
	onOpenFiles,
	onClipboard,
	onAttach,
	view,
	onView,
	claudeState,
}: {
	sessionId: string;
	role: TerminalRole | null;
	/** The socket is up and has said hello. */
	live: boolean;
	fontSize: number;
	scheme: SchemeId;
	onFontSize: (px: number) => void;
	onScheme: (scheme: SchemeId) => void;
	/** How this browser draws the terminal (kept in this browser, not with the shared settings). */
	renderer: RendererMode;
	onRenderer: (mode: RendererMode) => void;
	onTakeover: () => void;
	onStepDown: () => void;
	onDetach: () => void;
	/** False for a session that is not on this host: its files are not reachable from here. */
	filesAvailable?: boolean;
	/** What the Files button's tooltip says (where the files are, or why they cannot be reached). */
	filesTip?: string;
	/** Opens the Files app at the session's folder (the machine's files for a session on a machine). */
	onOpenFiles?: () => void;
	/** Opens the clipboard history. */
	onClipboard?: () => void;
	/** Files chosen with the Attach button: uploaded to the session's machine and their paths typed into the session. */
	onAttach?: (files: File[]) => void;
	/** Chat or Terminal, for a session that runs Claude Code: the toggle shows only when both are given. */
	view?: ViewChoice;
	onView?: (view: ViewChoice) => void;
	/** What Claude does in a session on a saved server, while no toggle stands for it. */
	claudeState?: ClaudeProbe["state"];
}) {
	const win = useTerminalWindow();
	const current = SCHEME_OPTIONS.find((o) => o.id === scheme);
	return (
		<div className="trm-tools">
			{view && onView ? <ViewToggle value={view} onChange={onView} /> : null}
			<ClaudeStateChip state={claudeState} />
			<div className="trm-tg-g">
				<Tip text="Smaller text">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="minus"
						aria-label="Smaller text"
						disabled={fontSize <= FONT_MIN}
						onClick={() => onFontSize(fontSize - 1)}
					/>
				</Tip>
				<span className="trm-font mono" role="status" aria-label="Font size">
					{fontSize} px
				</span>
				<Tip text="Larger text">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="plus"
						aria-label="Larger text"
						disabled={fontSize >= FONT_MAX}
						onClick={() => onFontSize(fontSize + 1)}
					/>
				</Tip>
			</div>
			<Menu
				align="start"
				label="Colour scheme"
				items={[
					{ heading: "Colour scheme" },
					...SCHEME_OPTIONS.map((option) => ({
						label: option.label,
						checked: option.id === scheme,
						onSelect: () => onScheme(option.id),
					})),
				]}
				trigger={
					<Button
						variant="ghost"
						size="sm"
						iconRight="chevron-down"
						className="trm-scheme"
						aria-label="Colour scheme"
					>
						<span className="dim">Colours</span>{" "}
						{current?.label.replace(" (follows theme)", "") ?? "Scheme"}
					</Button>
				}
			/>
			<Menu
				align="start"
				label="Renderer"
				items={[
					{ heading: "Renderer (this browser)" },
					...RENDERER_OPTIONS.map((option) => ({
						label: option.label,
						checked: option.id === renderer,
						onSelect: () => onRenderer(option.id),
					})),
				]}
				trigger={
					<Button
						variant="ghost"
						size="sm"
						iconRight="chevron-down"
						aria-label="Renderer"
					>
						<span className="dim">Drawing</span>{" "}
						{renderer === "auto" ? "GPU" : "Standard"}
					</Button>
				}
			/>
			<i className="trm-sep" />
			{onOpenFiles ? (
				<Tip
					text={
						filesTip ??
						(filesAvailable
							? "Files of this host"
							: "Files are not available for this session")
					}
				>
					<Button
						variant="ghost"
						size="sm"
						icon="folder"
						className={filesAvailable ? undefined : "trm-files-off"}
						// Not `disabled`: a disabled button shows no tooltip, and the tooltip is the reason.
						aria-disabled={filesAvailable ? undefined : true}
						onClick={filesAvailable ? onOpenFiles : undefined}
					>
						Files
					</Button>
				</Tip>
			) : null}
			{/* While the VS Code feature is off the button is not there: its reason is an edit of the server's config, not an owner's step. */}
			<VsCodeMenu sessionId={sessionId} role={role} live={live} hideWhenOff />
			<NavLink
				href={win.href(`/terminal/${sessionId}?history=true`)}
				className="btn btn-ghost btn-sm"
			>
				<Icon name="file-text" size="sm" />
				<span>History</span>
			</NavLink>
			{onClipboard ? (
				<Tip text="What programs in this session copied">
					<Button
						variant="ghost"
						size="sm"
						icon="clipboard"
						onClick={onClipboard}
					>
						Clipboard
					</Button>
				</Tip>
			) : null}
			{onAttach ? (
				<Tip text="Upload files and paste their paths into the session">
					<AttachButton onFiles={onAttach} />
				</Tip>
			) : null}
			<span className="grow" />
			{role === "mirror" ? (
				<Button
					size="sm"
					variant="primary"
					icon="arrow-down"
					onClick={onTakeover}
				>
					Take over
				</Button>
			) : role === "controller" ? (
				<Button size="sm" icon="eye" onClick={onStepDown} disabled={!live}>
					Step down
				</Button>
			) : null}
			<Button size="sm" icon="log-out" onClick={onDetach}>
				Detach
			</Button>
		</div>
	);
}
