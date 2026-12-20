/**
 * The exit codes of the `neo` CLI. `nothing` is `neo device approve` finding no waiting sign-in: a normal answer, kept apart from
 * `failed` so that `neo-power` (which runs the command for a press of the power button) can tell "nobody was waiting" from a command that
 * broke (a locked database, a migration error, the service's sandbox refusing a call). The codes 126 and 127 are the shell's, and
 * `runuser` answers 1 when it cannot run the command, so 3 can only come from the command itself. Its own file: the power service
 * reads it and must not load the CLI.
 */
export const EXIT = { done: 0, failed: 1, usage: 2, nothing: 3 } as const;
