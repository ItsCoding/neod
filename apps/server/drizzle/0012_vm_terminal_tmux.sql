-- ===== 2c.7: whether tmux is in an enrolled machine, kept across restarts =====
-- tmux_present: 1 tmux was there when last looked (enrolment, install, a session command), 0 it was missing, NULL not known
-- (a row from before this migration). tmux_checked_at: when that was seen (epoch ms).
ALTER TABLE `vm_terminal_target` ADD `tmux_present` integer;
--> statement-breakpoint
ALTER TABLE `vm_terminal_target` ADD `tmux_checked_at` integer;
