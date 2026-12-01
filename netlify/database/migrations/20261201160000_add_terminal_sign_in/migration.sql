-- Sign in from a terminal (`npx omgskills`): the terminal shows a short code, the person approves it on the web
-- while signed in, and the terminal then gets a device credential through the usual pairing exchange.
-- Only hashes of the two codes are kept. Rows live 10 minutes; old ones are removed when new ones are made.
CREATE TABLE device_login_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash text NOT NULL,
  user_code_hash text NOT NULL,
  code_challenge text NOT NULL,
  device_name text NOT NULL,
  platform text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  decision text,
  decided_at timestamptz,
  claimed_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT device_login_requests_name_check
    CHECK (char_length(device_name) BETWEEN 1 AND 100 AND device_name = btrim(device_name)),
  CONSTRAINT device_login_requests_platform_check CHECK (platform IN ('macos', 'windows', 'linux', 'other')),
  CONSTRAINT device_login_requests_decision_check CHECK (
    (decision IS NULL AND user_id IS NULL AND decided_at IS NULL)
    OR (decision IN ('approved', 'denied') AND user_id IS NOT NULL AND decided_at IS NOT NULL)
  ),
  CONSTRAINT device_login_requests_claim_check CHECK (claimed_at IS NULL OR decision = 'approved'),
  CONSTRAINT device_login_requests_expiry_check CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX device_login_requests_device_code_unique ON device_login_requests(device_code_hash);
CREATE UNIQUE INDEX device_login_requests_user_code_unique ON device_login_requests(user_code_hash);
CREATE INDEX device_login_requests_expires_idx ON device_login_requests(expires_at);

-- What kind of device holds a credential: NULL is the Mac app (every device before this), 'terminal' is the
-- command line. The platform is what the terminal reported, shown on the Devices list.
ALTER TABLE device_tokens
  ADD COLUMN client text,
  ADD COLUMN platform text,
  ADD CONSTRAINT device_tokens_client_check CHECK (client IS NULL OR client = 'terminal'),
  ADD CONSTRAINT device_tokens_platform_check CHECK (platform IS NULL OR platform IN ('macos', 'windows', 'linux', 'other'));

-- A terminal's one-time pairing code carries what the person approved (its name and platform), so the exchange
-- names the device from the approval rather than from what the terminal sends then. NULL for a Mac's code.
ALTER TABLE sync_tokens
  ADD COLUMN client text,
  ADD COLUMN platform text,
  ADD COLUMN device_name text,
  ADD CONSTRAINT sync_tokens_client_check CHECK (
    (client IS NULL AND platform IS NULL AND device_name IS NULL)
    OR (
      client = 'terminal' AND purpose = 'device_exchange'
      AND platform IN ('macos', 'windows', 'linux', 'other')
      AND char_length(device_name) BETWEEN 1 AND 100 AND device_name = btrim(device_name)
    )
  );
