-- Users, identities and sessions (docs/dsh_specs/dsh-login.md, "Data").
CREATE TABLE users (
  id text PRIMARY KEY CHECK (id ~ '^u[a-z2-7]{12}$'),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND email LIKE '%@%'),
  display_name text,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE TABLE identities (
  provider text NOT NULL CHECK (provider IN ('google', 'tailscale')),
  subject text NOT NULL,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  email_at_link text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_user ON identities (user_id);

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  entrance text NOT NULL CHECK (entrance IN ('public')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE allowed_domains (
  domain text PRIMARY KEY CHECK (domain = lower(domain) AND domain NOT LIKE '%@%')
);
