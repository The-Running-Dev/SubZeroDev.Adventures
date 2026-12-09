-- Per-entry checkpoints (engine 20-contract §7.2, S176): one fingerprint per log entry, taken
-- where that entry was committed. "An adapter stores the field and returns it unchanged", so a
-- session reloaded after a restart still captures with the digests of the entries committed
-- before it. NULL means none recorded (an older writer, or a session made by loadGame); the
-- engine never recomputes a missing one, so never backfill this column.
alter table sessions add column checkpoints jsonb;
