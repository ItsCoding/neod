-- ===== 2c.4: when a machine stopped, for "Ran 2 d ago" in the machine list =====
-- machine_runtime keeps its row after a stop now: started_at stays (0 = a stop neo saw without ever seeing the start),
-- stopped_at is when the stop was seen. A start clears stopped_at.
ALTER TABLE `machine_runtime` ADD `stopped_at` integer;
