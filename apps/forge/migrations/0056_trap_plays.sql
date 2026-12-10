CREATE TABLE `trap_plays` (
	`id` text PRIMARY KEY NOT NULL,
	`job` text NOT NULL,
	`task` text NOT NULL,
	`seed` integer NOT NULL,
	`model` text NOT NULL,
	`trap_text` text NOT NULL,
	`trap_sha256` text NOT NULL,
	`signals` text,
	`verdict` text DEFAULT 'running' NOT NULL,
	`reason` text,
	`passed` integer,
	`traps_triggered` text,
	`replay_id` text,
	`log` text,
	`result` text,
	`replay_seal` text,
	`neurons` real,
	`via` text NOT NULL,
	`ours` integer DEFAULT false NOT NULL,
	`candidate` integer DEFAULT false NOT NULL,
	`review_state` text DEFAULT 'unreviewed' NOT NULL,
	`reviewed_at` integer,
	`reviewed_by` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `trap_plays_created` ON `trap_plays` (`created_at`);--> statement-breakpoint
CREATE INDEX `trap_plays_review` ON `trap_plays` (`candidate`,`review_state`);