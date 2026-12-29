-- What neod knows of an old copy a move left: `here`, the app ran on it after the move; `inUse`, it ran on the copy it uses now. No value:
-- nobody saw it run, or the row is older than this.
ALTER TABLE `stack_data_old` ADD COLUMN `ran` text;
