-- Whether an old copy of an app's data is all of it: 1 yes, 0 no. No value: not known, as of a row that is older than this.
ALTER TABLE `stack_data_old` ADD COLUMN `whole` integer;
