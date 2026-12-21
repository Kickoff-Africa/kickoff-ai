-- Partners: invited by an admin, they sign in with an emailed code and manage
-- their own API keys (see routes/partnerAccount.ts).
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'partner'));

CREATE INDEX IF NOT EXISTS idx_api_keys_created_by ON api_keys(created_by);
