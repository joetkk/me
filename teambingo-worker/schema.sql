CREATE TABLE IF NOT EXISTS confirmations (
  session_id TEXT PRIMARY KEY,
  first_attempt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'review')),
  lease_until INTEGER NOT NULL DEFAULT 0,
  email_id TEXT
);
