-- Per-workspace switch: the tracker page groups cases by state (read from the
-- first two letters of the CNR) instead of North/South/East/West zones, and is
-- labelled "State tracker". Safe to rerun.

alter table public.workspaces
  add column if not exists tracker_by_state boolean not null default false;
