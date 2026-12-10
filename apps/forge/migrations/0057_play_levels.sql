ALTER TABLE `trap_plays` ADD `level` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `trap_plays` ADD `daily_id` text;--> statement-breakpoint
ALTER TABLE `trap_plays` ADD `goal_trap` text;--> statement-breakpoint
ALTER TABLE `trap_plays` ADD `checker` text;--> statement-breakpoint
ALTER TABLE `trap_plays` ADD `share_id` text;--> statement-breakpoint
ALTER TABLE `trap_plays` ADD `share_trap` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `trap_plays_daily` ON `trap_plays` (`daily_id`,`verdict`);--> statement-breakpoint
CREATE UNIQUE INDEX `trap_plays_share` ON `trap_plays` (`share_id`);