CREATE TABLE session_pilot.sessions (
  owner_id text NOT NULL,
  source text NOT NULL DEFAULT 'dsh' CHECK (source = 'dsh'),
  session_id text NOT NULL,
  generation integer NOT NULL,
  title text NOT NULL,
  prompt_count integer NOT NULL,
  created_at timestamptz,
  updated_at timestamptz NOT NULL,
  status text NOT NULL,
  PRIMARY KEY (owner_id, source, session_id)
);
CREATE TABLE session_pilot.session_events (
  owner_id text NOT NULL,
  source text NOT NULL DEFAULT 'dsh' CHECK (source = 'dsh'),
  session_id text NOT NULL,
  generation integer NOT NULL,
  seq integer NOT NULL,
  kind text NOT NULL,
  role text,
  at timestamptz,
  message text,
  PRIMARY KEY (owner_id, source, session_id, generation, seq),
  FOREIGN KEY (owner_id, source, session_id)
    REFERENCES session_pilot.sessions (owner_id, source, session_id) ON DELETE CASCADE
);
CREATE TABLE session_pilot.ingest_checkpoints (
  owner_id text NOT NULL,
  source text NOT NULL DEFAULT 'dsh' CHECK (source = 'dsh'),
  session_id text NOT NULL,
  generation integer NOT NULL,
  source_file text NOT NULL,
  position integer NOT NULL,
  prefix_digest text NOT NULL,
  PRIMARY KEY (owner_id, source, session_id),
  FOREIGN KEY (owner_id, source, session_id)
    REFERENCES session_pilot.sessions (owner_id, source, session_id) ON DELETE CASCADE
);
