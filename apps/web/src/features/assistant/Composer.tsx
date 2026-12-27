import type { AssistantModel, AutonomyLevel } from "@neo/shared";
import {
	type ClipboardEvent,
	type DragEvent,
	type ReactNode,
	useRef,
	useState,
} from "react";
import TextareaAutosize from "react-textarea-autosize";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
	AttachButton,
	type useWaitingFiles,
	WaitingFiles,
} from "./Attachments";
import { canSend } from "./attach";
import { AutonomySwitch, ModelMenu, PhoneChip } from "./PromptBar";
import { isTyping } from "./pasted";
import type { ComposerBlock } from "./slot";

/**
 * The prompt bar: the text field, the attach button, the model menu and the autonomy switch (phone: one combined chip), Send.
 * Another chat's run, or this chat's own, disables the field and says why; nothing can be sent into a refused slot.
 */
export function Composer({
	value,
	onChange,
	block,
	phone,
	model,
	level,
	files,
	sending,
	placeholder,
	onSend,
	onModel,
	onLevel,
	webGranted = false,
	onRevokeWeb,
	onOpenOwner,
	onStopOwner,
	noKey = false,
	ring,
}: {
	/** How full the model's context is, beside Send. */
	ring?: ReactNode;
	value: string;
	/** `typed`: a person typed this change, so it is no pasted or dropped text. */
	onChange(value: string, typed: boolean): void;
	block: ComposerBlock;
	phone: boolean;
	model: AssistantModel;
	level: AutonomyLevel;
	files: ReturnType<typeof useWaitingFiles>;
	sending: boolean;
	placeholder: string;
	onSend(): void;
	onModel(model: AssistantModel): void;
	onLevel(level: AutonomyLevel): void;
	/** The chat has the conversation's grant of web access: the phone's chip sheet shows it, with its revoke. */
	webGranted?: boolean;
	onRevokeWeb?(): void;
	onOpenOwner(chatId: string): void;
	onStopOwner(chatId: string): void;
	/** No Anthropic API key is set: nothing can be sent (the page's banner says so, with the way to add one). */
	noKey?: boolean;
}) {
	const [dragging, setDragging] = useState(false);
	const field = useRef<HTMLTextAreaElement>(null);
	const off = block !== null;
	const ready = !off && !noKey && !sending && canSend(files.list, value);

	const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const pasted = Array.from(event.clipboardData.files);
		if (pasted.length === 0) return;
		event.preventDefault();
		files.add(pasted);
	};
	const drop = (event: DragEvent) => {
		event.preventDefault();
		setDragging(false);
		if (off) return;
		const dropped = Array.from(event.dataTransfer.files);
		if (dropped.length > 0) files.add(dropped);
	};

	return (
		<footer className="asst-comp">
			<div className="asst-comp-in">
				{block?.kind === "busy-other" ? (
					<div className="asst-busy" role="status">
						<Icon name="loader" spin />
						<span className="grow">
							The Assistant is working in "<b>{block.ownerTitle}</b>".{" "}
							<button
								type="button"
								className="asst-lnk"
								onClick={() => onOpenOwner(block.ownerId)}
							>
								Open it
							</button>{" "}
							or{" "}
							<button
								type="button"
								className="asst-lnk"
								onClick={() => onStopOwner(block.ownerId)}
							>
								stop it
							</button>
							.
						</span>
					</div>
				) : block ? (
					<div className="asst-busy" role="status">
						<Icon name="loader" spin />
						<span className="grow">{block.text}</span>
					</div>
				) : null}
				<section
					className={`asst-box${off ? " is-off" : ""}${dragging ? " is-drop" : ""}`}
					aria-label="Message the Assistant"
					onDragOver={(event) => {
						if (off) return;
						event.preventDefault();
						setDragging(true);
					}}
					onDragLeave={() => setDragging(false)}
					onDrop={drop}
				>
					<WaitingFiles list={files.list} onRemove={files.remove} />
					<TextareaAutosize
						ref={field}
						className="asst-ta"
						minRows={1}
						maxRows={6}
						aria-label="Message the Assistant"
						spellCheck
						value={value}
						disabled={off}
						placeholder={
							block?.kind === "busy-other"
								? "Waiting for the other chat to finish"
								: placeholder
						}
						onChange={(event) =>
							onChange(
								event.target.value,
								isTyping((event.nativeEvent as InputEvent).inputType),
							)
						}
						onPaste={paste}
						onKeyDown={(event) => {
							// An Enter that confirms an input-method candidate must not send.
							if (
								event.key !== "Enter" ||
								event.shiftKey ||
								event.nativeEvent.isComposing
							)
								return;
							event.preventDefault();
							if (ready) onSend();
						}}
					/>
					<div className="asst-box-f">
						<AttachButton onFiles={files.add} />
						<span className="asst-bar">
							{phone ? (
								<PhoneChip
									model={model}
									level={level}
									disabled={off}
									onModel={onModel}
									onLevel={onLevel}
									webGranted={webGranted}
									onRevokeWeb={onRevokeWeb}
								/>
							) : (
								<>
									<ModelMenu model={model} disabled={off} onChange={onModel} />
									<AutonomySwitch level={level} onChange={onLevel} />
								</>
							)}
						</span>
						<span className="asst-hint">
							Enter sends · Shift+Enter new line
						</span>
						{ring}
						<Button
							variant="primary"
							size="sm"
							icon="send"
							disabled={!ready}
							disabledReason={
								noKey && !off ? "Add an Anthropic API key to send" : undefined
							}
							onClick={onSend}
						>
							Send
						</Button>
					</div>
				</section>
			</div>
		</footer>
	);
}
