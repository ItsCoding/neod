-- ===== Why a session ended =====
-- `session.ended_by` says why `revoked_at` was set: `idle`, `expired` (past its length), `signin-off` (sign-in was switched off on its
-- network), `replaced` (the same device signed in again) or `revoked` (the owner ended it on purpose: a logout, a revoked device, the
-- sessions that turning 2FA on ends). An Assistant run whose own session ended by `idle`, `expired` or `replaced` goes on under another
-- live session of the owner; one whose session ended any other way, or has no reason (a row from before this column), stops. Null while live.
ALTER TABLE `session` ADD `ended_by` text;
