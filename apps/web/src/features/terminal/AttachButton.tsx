import { useRef } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";

/**
 * "Attach file": a button that opens the file picker (several files; on a phone the photo library and the files app).
 * The files are handed to `onFiles`; the picker's value is reset so the same file can be chosen twice.
 */
export function AttachButton({
	onFiles,
	iconOnly = false,
	onClick,
	...rest
}: {
	onFiles: (files: File[]) => void;
	iconOnly?: boolean;
} & Omit<ButtonProps, "children" | "icon" | "iconOnly">) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<>
			{/* The rest (and the ref) are what a tooltip trigger hands its child. */}
			<Button
				variant="ghost"
				size="sm"
				icon="upload"
				{...rest}
				iconOnly={iconOnly}
				aria-label="Attach file"
				onClick={(event) => {
					onClick?.(event);
					input.current?.click();
				}}
			>
				Attach
			</Button>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				aria-label="Choose files to attach"
				data-testid="attach-input"
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = "";
					if (files.length > 0) onFiles(files);
				}}
			/>
		</>
	);
}
