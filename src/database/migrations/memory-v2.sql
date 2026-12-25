-- v0.14.0 Memory System Rebuild & Episodic Memory schema.
-- Keeps existing storage compatible with postgres:17.12-bookworm while enabling
-- pgvector automatically when the extension is installed in the Postgres image.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
  END IF;
END $$;

-- 1. Settings: workspace default policy, multi-turn/episode consent, optional embedding binding.
ALTER TABLE memory_settings
  ADD COLUMN IF NOT EXISTS policy_prompt text NOT NULL DEFAULT '' CHECK (char_length(policy_prompt) <= 2000),
  ADD COLUMN IF NOT EXISTS policy_version uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS multi_turn_consent boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS embedding_config jsonb;

-- Only reset pending work when consent, scope exclusion, endpoints, organizer, or multi-turn consent change.
-- Editing policy_prompt / policy_version or embedding_config preserves pending work.
CREATE OR REPLACE FUNCTION workbench_scope.memory_reset() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.enabled IS DISTINCT FROM NEW.enabled
     OR OLD.endpoints IS DISTINCT FROM NEW.endpoints
     OR OLD.excluded IS DISTINCT FROM NEW.excluded
     OR OLD.organizer IS DISTINCT FROM NEW.organizer
     OR OLD.multi_turn_consent IS DISTINCT FROM NEW.multi_turn_consent THEN
    DELETE FROM public.memory_pending WHERE workspace_id = NEW.workspace_id;
    NEW.collect_since := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;

-- 2. Project-level policy inheritance (inherit / append / override).
CREATE TABLE IF NOT EXISTS memory_project_policies (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  mode text NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit', 'append', 'override')),
  policy_prompt text NOT NULL DEFAULT '' CHECK (char_length(policy_prompt) <= 2000),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, project_id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id) ON DELETE CASCADE
);
ALTER TABLE memory_project_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_policy_owner ON memory_project_policies TO workbench_web
  USING (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace());
CREATE POLICY project_policy_reader ON memory_project_policies FOR SELECT TO workbench_worker
  USING (workspace_id = workbench_scope.workspace());
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_project_policies TO workbench_web;
GRANT SELECT ON memory_project_policies TO workbench_worker;

-- 3. Extend p3_memories with option dependencies, normalized topic key, lexical search text and optional vectors.
ALTER TABLE p3_memories
  ADD COLUMN IF NOT EXISTS option_runs uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS topic_key text,
  ADD COLUMN IF NOT EXISTS search_text text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS embedding real[],
  ADD COLUMN IF NOT EXISTS embedding_model text,
  ADD COLUMN IF NOT EXISTS embedding_dim integer,
  ADD COLUMN IF NOT EXISTS embedding_hash text;
CREATE INDEX IF NOT EXISTS memory_option_runs ON p3_memories USING gin(option_runs);
CREATE INDEX IF NOT EXISTS memory_topic_key ON p3_memories(workspace_id, project_id, topic_key) WHERE topic_key IS NOT NULL;
GRANT INSERT (explicit_evidence, option_runs, topic_key, search_text, embedding, embedding_model, embedding_dim, embedding_hash)
  ON p3_memories TO workbench_web, workbench_worker;
GRANT UPDATE (option_runs, topic_key, search_text, embedding, embedding_model, embedding_dim, embedding_hash)
  ON p3_memories TO workbench_web, workbench_worker;

-- 4. Immutable multi-version history for semantic memories (up to 20 revisions / 180 days).
CREATE TABLE IF NOT EXISTS memory_revisions (
  memory_id uuid NOT NULL REFERENCES p3_memories(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  revision integer NOT NULL CHECK (revision >= 1),
  hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('preference', 'fact', 'decision')),
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  stage text NOT NULL CHECK (stage IN ('active', 'long', 'archived')),
  locked boolean NOT NULL,
  evidence uuid[] NOT NULL DEFAULT '{}',
  explicit_evidence uuid[] NOT NULL DEFAULT '{}',
  option_runs uuid[] NOT NULL DEFAULT '{}',
  supported_at timestamptz,
  actor text NOT NULL CHECK (actor IN ('user', 'agent', 'organizer', 'rollback', 'migration')),
  source_run uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (memory_id, revision),
  FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_revisions_scope ON memory_revisions(workspace_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS memory_revisions_evidence ON memory_revisions USING gin(evidence);
CREATE INDEX IF NOT EXISTS memory_revisions_options ON memory_revisions USING gin(option_runs);
ALTER TABLE memory_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY memory_revisions_owner ON memory_revisions TO workbench_web
  USING (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace());
CREATE POLICY memory_revisions_worker ON memory_revisions TO workbench_worker
  USING (workspace_id = workbench_scope.workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace());
GRANT SELECT, INSERT, DELETE ON memory_revisions TO workbench_web, workbench_worker;

-- Backfill current pointer metadata into memory_revisions for existing rows.
-- Title/summary are backfilled lazily by the file layer on first read or update.
INSERT INTO memory_revisions(
  memory_id, workspace_id, project_id, revision, hash, kind, title, summary,
  stage, locked, evidence, explicit_evidence, option_runs, supported_at, actor, source_run, created_at
)
SELECT
  id, workspace_id, project_id, revision, hash, kind, '', '',
  stage, locked, evidence, explicit_evidence, option_runs, supported_at, 'migration', source_run, updated_at
FROM p3_memories
ON CONFLICT (memory_id, revision) DO NOTHING;

-- 5. Pending implicit candidates (waiting up to 30 days for cross-session corroboration).
CREATE TABLE IF NOT EXISTS memory_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  segment_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('preference', 'fact', 'decision')),
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  content text NOT NULL,
  topic_key text NOT NULL,
  evidence uuid[] NOT NULL,
  option_runs uuid[] NOT NULL DEFAULT '{}',
  quote text NOT NULL,
  consent uuid NOT NULL,
  policy_version uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 days',
  FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (workspace_id, segment_id, topic_key)
);
CREATE INDEX IF NOT EXISTS memory_candidates_scope ON memory_candidates(workspace_id, project_id, expires_at);
CREATE INDEX IF NOT EXISTS memory_candidates_evidence ON memory_candidates USING gin(evidence);
CREATE INDEX IF NOT EXISTS memory_candidates_options ON memory_candidates USING gin(option_runs);
ALTER TABLE memory_candidates ENABLE ROW LEVEL SECURITY;
CREATE POLICY memory_candidates_owner ON memory_candidates TO workbench_web
  USING (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace());
CREATE POLICY memory_candidates_worker ON memory_candidates TO workbench_worker
  USING (workspace_id = workbench_scope.workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace());
GRANT SELECT (id, workspace_id, project_id, evidence, created_at, expires_at) ON memory_candidates TO workbench_web;
GRANT DELETE ON memory_candidates TO workbench_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_candidates TO workbench_worker;

-- 6. Conflict queue for contradictory or low/medium-confidence overwrites.
CREATE TABLE IF NOT EXISTS memory_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  target_id uuid REFERENCES p3_memories(id) ON DELETE CASCADE,
  target_revision integer,
  kind text NOT NULL CHECK (kind IN ('preference', 'fact', 'decision')),
  proposed_title text NOT NULL,
  proposed_summary text NOT NULL DEFAULT '',
  proposed_content text NOT NULL,
  reason text NOT NULL DEFAULT '',
  confidence text NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  evidence uuid[] NOT NULL,
  option_runs uuid[] NOT NULL DEFAULT '{}',
  quote text NOT NULL DEFAULT '',
  dedupe_key text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'kept_old', 'accepted_new', 'split', 'invalidated')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_conflicts_open_dedupe
  ON memory_conflicts(workspace_id, dedupe_key) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS memory_conflicts_scope ON memory_conflicts(workspace_id, project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS memory_conflicts_evidence ON memory_conflicts USING gin(evidence);
CREATE INDEX IF NOT EXISTS memory_conflicts_options ON memory_conflicts USING gin(option_runs);
ALTER TABLE memory_conflicts ENABLE ROW LEVEL SECURITY;
CREATE POLICY memory_conflicts_owner ON memory_conflicts TO workbench_web
  USING (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace());
CREATE POLICY memory_conflicts_worker ON memory_conflicts TO workbench_worker
  USING (workspace_id = workbench_scope.workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace());
GRANT SELECT, UPDATE (status, resolved_at), DELETE ON memory_conflicts TO workbench_web;
GRANT SELECT, INSERT, UPDATE (status, resolved_at), DELETE ON memory_conflicts TO workbench_worker;

-- 7. Episodic memory store (append-only session segment summaries, separate from semantic rules).
CREATE TABLE IF NOT EXISTS memory_episodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  session_id uuid NOT NULL REFERENCES p1_sessions(id) ON DELETE CASCADE,
  segment_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  title text NOT NULL,
  summary text NOT NULL,
  decisions jsonb NOT NULL DEFAULT '[]',
  open_items jsonb NOT NULL DEFAULT '[]',
  source_runs uuid[] NOT NULL,
  search_text text NOT NULL DEFAULT '',
  stage text NOT NULL DEFAULT 'active' CHECK (stage IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  embedding real[],
  embedding_model text,
  embedding_dim integer,
  embedding_hash text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (workspace_id, segment_id)
);
CREATE INDEX IF NOT EXISTS memory_episodes_scope ON memory_episodes(workspace_id, project_id, stage, occurred_at DESC);
CREATE INDEX IF NOT EXISTS memory_episodes_sources ON memory_episodes USING gin(source_runs);
ALTER TABLE memory_episodes ENABLE ROW LEVEL SECURITY;
CREATE POLICY memory_episodes_owner ON memory_episodes TO workbench_web
  USING (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace());
CREATE POLICY memory_episodes_worker ON memory_episodes TO workbench_worker
  USING (workspace_id = workbench_scope.workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace());
GRANT SELECT, UPDATE (stage, updated_at), DELETE ON memory_episodes TO workbench_web;
GRANT SELECT, INSERT, UPDATE (stage, updated_at, embedding, embedding_model, embedding_dim, embedding_hash), DELETE ON memory_episodes TO workbench_worker;

-- Tombstones prevent deleted episode segments from being replayed.
CREATE TABLE IF NOT EXISTS memory_deleted_segments (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  segment_id text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, segment_id)
);
ALTER TABLE memory_deleted_segments ENABLE ROW LEVEL SECURITY;
CREATE POLICY deleted_segments_owner ON memory_deleted_segments TO workbench_web
  USING (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace())
  WITH CHECK (workspace_id = workbench_scope.workspace() AND workspace_id = workbench_scope.user_workspace());
CREATE POLICY deleted_segments_worker ON memory_deleted_segments FOR SELECT TO workbench_worker
  USING (workspace_id = workbench_scope.workspace());
GRANT SELECT, INSERT, DELETE ON memory_deleted_segments TO workbench_web;
GRANT SELECT ON memory_deleted_segments TO workbench_worker;

-- Extend maintenance lookup so worker sweeps expired revisions, candidates, and episodes too.
CREATE OR REPLACE FUNCTION workbench_scope.memory_maintenance() RETURNS TABLE(workspace uuid, project uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT workspace_id, project_id FROM public.p3_memories
  WHERE deadline <= now() OR undo_until <= now()
  UNION
  SELECT workspace_id, project_id FROM public.memory_candidates
  WHERE expires_at <= now()
  UNION
  SELECT workspace_id, project_id FROM public.memory_episodes
  WHERE (stage = 'active' AND end_at <= now() - interval '90 days')
     OR end_at <= now() - interval '180 days'
  LIMIT 64
$$;

-- Purge expired archived memories, expired candidates, old episodes, and stale revisions safely.
CREATE OR REPLACE FUNCTION workbench_scope.purge_archived(target uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := workbench_scope.workspace();
BEGIN
  DELETE FROM public.p3_memories WHERE workspace_id = w
    AND project_id IS NOT DISTINCT FROM target AND stage = 'archived' AND deadline <= now();
  DELETE FROM public.memory_candidates WHERE workspace_id = w
    AND project_id IS NOT DISTINCT FROM target AND expires_at <= now();
  UPDATE public.memory_episodes SET stage = 'archived', updated_at = now()
    WHERE workspace_id = w AND project_id IS NOT DISTINCT FROM target
      AND stage = 'active' AND end_at <= now() - interval '90 days';
  DELETE FROM public.memory_episodes WHERE workspace_id = w
    AND project_id IS NOT DISTINCT FROM target AND end_at <= now() - interval '180 days';
  DELETE FROM public.memory_revisions r
    USING public.p3_memories m
    WHERE r.memory_id = m.id AND m.workspace_id = w AND m.project_id IS NOT DISTINCT FROM target
      AND r.revision <> m.revision
      AND (r.created_at <= now() - interval '180 days'
        OR r.revision NOT IN (
          SELECT rev.revision FROM public.memory_revisions rev
          WHERE rev.memory_id = m.id ORDER BY rev.revision DESC LIMIT 20
        ));
END $$;

-- 8. Cascade source removal across memories, revisions, candidates, conflicts, and episodes.
CREATE OR REPLACE FUNCTION workbench_scope.memory_source_removed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  note record;
  votes integer;
  first_seen timestamptz;
  last_seen timestamptz;
  latest uuid;
  remaining uuid[];
  remaining_opts uuid[];
  lost_option boolean;
  keep_long boolean;
BEGIN
  -- Drop episodes, candidates and invalidate conflicts referencing the deleted run.
  DELETE FROM public.memory_episodes
    WHERE workspace_id = OLD.workspace_id AND source_runs @> ARRAY[OLD.id];
  DELETE FROM public.memory_candidates
    WHERE workspace_id = OLD.workspace_id
      AND (evidence @> ARRAY[OLD.id] OR option_runs @> ARRAY[OLD.id]);
  UPDATE public.memory_conflicts
    SET status = 'invalidated', resolved_at = clock_timestamp()
    WHERE workspace_id = OLD.workspace_id AND status = 'open'
      AND (evidence @> ARRAY[OLD.id] OR option_runs @> ARRAY[OLD.id]);

  -- Remove historical revisions that depended on the deleted run (except current revision pointer).
  DELETE FROM public.memory_revisions r
    USING public.p3_memories m
    WHERE r.memory_id = m.id AND r.workspace_id = OLD.workspace_id
      AND r.revision <> m.revision
      AND r.actor <> 'user'
      AND (r.evidence @> ARRAY[OLD.id] OR r.option_runs @> ARRAY[OLD.id]);

  FOR note IN SELECT * FROM public.p3_memories
    WHERE workspace_id = OLD.workspace_id
      AND (evidence @> ARRAY[OLD.id] OR option_runs @> ARRAY[OLD.id])
    FOR UPDATE LOOP
    remaining := array_remove(note.explicit_evidence, OLD.id);
    remaining_opts := array_remove(note.option_runs, OLD.id);
    lost_option := note.option_runs @> ARRAY[OLD.id];

    -- If a required option turn is deleted and no independent explicit evidence remains, invalidate.
    WITH sessions AS (
      SELECT DISTINCT ON (session_id) id, created_at FROM public.p1_runs
      WHERE workspace_id = OLD.workspace_id AND id = ANY(note.evidence) AND id <> OLD.id
      ORDER BY session_id, created_at, id
    )
    SELECT count(*), min(created_at), max(created_at), (array_agg(id ORDER BY created_at DESC))[1]
      INTO votes, first_seen, last_seen, latest FROM sessions;

    -- When the only option context for a single-session decision is deleted, expire the derived note.
    IF lost_option AND votes <= 1 THEN
      votes := 0;
      remaining := '{}';
    END IF;

    keep_long := cardinality(remaining) > 0 OR (note.kind = 'preference' AND votes >= 3
      AND last_seen - first_seen BETWEEN interval '14 days' AND interval '90 days');

    UPDATE public.p3_memories SET
      evidence = array_remove(evidence, OLD.id),
      option_runs = remaining_opts,
      source_run = latest,
      explicit_evidence = remaining,
      standing = cardinality(remaining) > 0,
      supported_at = last_seen,
      previous_hash = NULL,
      undo_until = now(),
      stage = CASE WHEN stage = 'archived' THEN stage WHEN keep_long THEN 'long' ELSE 'active' END,
      deadline = CASE WHEN stage = 'archived' THEN deadline
        WHEN keep_long THEN NULL
        WHEN votes = 0 OR (NOT (cardinality(remaining) > 0) AND votes < 2) THEN now()
        ELSE last_seen + CASE WHEN kind = 'preference' THEN interval '90 days' ELSE interval '180 days' END END
    WHERE id = note.id;
  END LOOP;
  RETURN OLD;
END $$;

-- 9. Dynamic reservation overload for memory_admit while keeping the 5-arg signature compatible.
CREATE OR REPLACE FUNCTION workbench_scope.memory_admit(
  project uuid, model_name text, batch uuid, expanded boolean, isolated boolean, requested_cost integer
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  w uuid := workbench_scope.workspace();
  moment timestamptz;
  month_start date;
  lim jsonb;
  usage record;
  trial workbench_scope.memory_trials%ROWTYPE;
  ticket uuid := nullif(current_setting('workbench.memory_trial', true), '')::uuid;
  platform jsonb;
  reason text;
  cost integer;
  total_calls bigint;
  total_tokens bigint;
  own_calls bigint;
  own_tokens bigint;
  own_last timestamptz;
  scope_last timestamptz;
  call_limit constant integer := 30;
  token_limit constant integer := 204000;
  daily_own_calls integer;
  daily_own_tokens integer;
  monthly_cap integer;
  scope_cd interval;
BEGIN
  IF expanded IS NULL OR isolated IS NULL OR model_name IS NULL OR
    NOT EXISTS (SELECT FROM public.memory_settings WHERE workspace_id = w AND enabled AND organizer = model_name)
    THEN RETURN 'disabled'; END IF;
  IF w IS NULL OR NOT pg_try_advisory_xact_lock(421816, 1) THEN
    RETURN CASE WHEN ticket IS NULL THEN 'busy' ELSE 'dispatchBusy' END;
  END IF;
  PERFORM workbench_usage.lock_scope(w);
  moment := clock_timestamp();
  IF ticket IS NOT NULL THEN
    SELECT r.* INTO trial FROM workbench_scope.memory_trials r JOIN workbench_scope.trial_workspaces t
      ON t.id = r.workspace AND t.version = r.consent
      WHERE r.id = ticket AND r.workspace = w AND r.project IS NOT DISTINCT FROM memory_admit.project
        AND r.result = 'running' AND r.requested > moment - interval '5 minutes';
    IF NOT FOUND THEN RETURN 'disabled'; END IF;
  END IF;
  month_start := workbench_usage.cycle(moment);
  cost := CASE WHEN requested_cost IS NOT NULL THEN least(16000, greatest(1600, requested_cost))
               WHEN expanded THEN 10000 ELSE 6800 END;
  platform := workbench_scope.memory_platform(model_name, isolated, trial.workspace, moment, expanded);
  reason := platform->'reasons'->>0;
  IF reason IS NOT NULL THEN
    IF ticket IS NULL AND reason <> 'busy' THEN RETURN 'global'; END IF;
    RETURN reason;
  END IF;
  SELECT count(*), coalesce(sum(charged_tokens), 0),
    count(*) FILTER (WHERE workspace_id = w),
    coalesce(sum(charged_tokens) FILTER (WHERE workspace_id = w), 0),
    max(created_at) FILTER (WHERE workspace_id = w),
    max(created_at) FILTER (WHERE workspace_id = w AND memory_project IS NOT DISTINCT FROM project)
  INTO total_calls, total_tokens, own_calls, own_tokens, own_last, scope_last
  FROM workbench_usage.ledger WHERE run_type = 'memory' AND created_at > moment - interval '24 hours';

  IF total_calls >= call_limit OR total_tokens + cost > token_limit THEN
    IF ticket IS NULL THEN RETURN 'global'; END IF;
    RETURN 'platformTokens';
  END IF;

  daily_own_calls := CASE WHEN expanded THEN 4 ELSE 3 END;
  daily_own_tokens := CASE WHEN expanded THEN 40000 ELSE 20400 END;
  monthly_cap := CASE WHEN expanded THEN 1200000 ELSE 300000 END;
  scope_cd := CASE WHEN expanded THEN interval '6 hours' ELSE interval '12 hours' END;

  IF own_calls >= daily_own_calls OR own_tokens + cost > daily_own_tokens
     OR own_last > moment - coalesce(make_interval(secs => trial.account_wait), interval '6 hours')
     OR scope_last > moment - coalesce(make_interval(secs => trial.scope_wait), scope_cd)
     THEN RETURN 'cooldown'; END IF;

  lim := workbench_usage.effective(w);
  SELECT count(*) AS calls,
    coalesce(sum(CASE WHEN state IN ('reserved', 'started') THEN reserved_tokens ELSE charged_tokens END), 0) AS tokens,
    coalesce(sum(charged_tokens) FILTER (WHERE run_type = 'memory'), 0) AS monthly
  INTO usage FROM workbench_usage.ledger
  WHERE workspace_id = w AND cycle = month_start AND metric = 'model'
    AND state IN ('reserved', 'started', 'settled');

  IF usage.monthly + cost > monthly_cap
     OR usage.calls + 1 > (lim->>'monthModelCalls')::bigint * 0.8
     OR usage.tokens + cost > (lim->>'monthTokens')::bigint * 0.8
     OR (lim->>'runTokens')::bigint < cost OR (lim->>'runModelCalls')::bigint < 1
     THEN RETURN 'budget'; END IF;

  INSERT INTO workbench_usage.ledger(
    id, workspace_id, run_type, run_id, operation_id, cycle, metric, model,
    memory_project, state, reserved_tokens, charged_tokens, quality, outcome, settled_at
  ) VALUES (
    batch, w, 'memory', batch, batch, month_start, 'model', model_name,
    project, 'settled', cost, cost, 'unknown', 'unknown', moment
  );
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION workbench_scope.memory_admit(uuid, text, uuid, boolean, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.memory_admit(uuid, text, uuid, boolean, boolean, integer) TO workbench_worker;

-- Keep chat history queue status check compatible and expose conflict/episode status safely.
CREATE OR REPLACE FUNCTION workbench_scope.memory_run_review(target_run uuid, target_project uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM public.p3_memories m
      WHERE m.workspace_id = workbench_scope.workspace()
        AND m.project_id IS NOT DISTINCT FROM target_project
        AND m.stage <> 'archived'
        AND (m.deadline IS NULL OR m.deadline > now())
        AND m.evidence @> ARRAY[target_run]
    ) THEN 'saved'
    WHEN EXISTS (
      SELECT 1 FROM public.memory_conflicts c
      WHERE c.workspace_id = workbench_scope.workspace()
        AND c.project_id IS NOT DISTINCT FROM target_project
        AND c.status = 'open'
        AND (c.evidence @> ARRAY[target_run] OR c.option_runs @> ARRAY[target_run])
    ) THEN 'conflict'
    WHEN EXISTS (
      SELECT 1 FROM public.memory_pending q
      WHERE q.workspace_id = workbench_scope.workspace() AND q.run_id = target_run
    ) OR EXISTS (
      SELECT 1 FROM public.memory_candidates c
      WHERE c.workspace_id = workbench_scope.workspace()
        AND c.project_id IS NOT DISTINCT FROM target_project
        AND c.expires_at > now()
        AND (c.evidence @> ARRAY[target_run] OR c.option_runs @> ARRAY[target_run])
    ) THEN 'pending'
    WHEN EXISTS (
      SELECT 1 FROM public.memory_episodes e
      WHERE e.workspace_id = workbench_scope.workspace()
        AND e.project_id IS NOT DISTINCT FROM target_project
        AND e.source_runs @> ARRAY[target_run]
    ) THEN 'episode'
    ELSE 'unconfirmed'
  END
$$;
REVOKE ALL ON FUNCTION workbench_scope.memory_run_review(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.memory_run_review(uuid, uuid) TO workbench_web;
