import { Button, type ButtonProps } from "./button";

/** The "Try again" button of an error state (design rule 7). Give it the query's `refetch`, or an `onClick`. */
export function RetryButton({
	loading,
	onClick,
	children = "Try again",
	...props
}: Omit<ButtonProps, "icon"> & { children?: string }) {
	return (
		<Button
			icon="refresh"
			size="sm"
			loading={loading}
			onClick={onClick}
			{...props}
		>
			{children}
		</Button>
	);
}
