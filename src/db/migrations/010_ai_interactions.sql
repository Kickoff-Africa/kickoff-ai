-- One row per AI reply, recording only the metadata the management dashboard
-- needs (category, outcome, latency). The dashboard never shows conversation
-- contents; `question` is kept (PII-scrubbed, truncated) solely to power the
-- "Frequently asked" and "Unanswered" widgets.
CREATE TABLE IF NOT EXISTS ai_interactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'whatsapp')),
  -- Opaque, non-reversible visitor key (the public chat has no logins, so every
  -- visitor shares one guest user row; see services/interactionAnalytics.ts).
  user_key VARCHAR(80) NOT NULL,
  category VARCHAR(40) NOT NULL,
  response_status VARCHAR(20) NOT NULL CHECK (response_status IN ('successful', 'fallback', 'cancelled')),
  response_time_ms INTEGER NOT NULL,
  question TEXT NOT NULL,
  used_knowledge_base BOOLEAN NOT NULL DEFAULT FALSE,
  used_wakanow_search BOOLEAN NOT NULL DEFAULT FALSE,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_interactions_created_at ON ai_interactions(created_at);
CREATE INDEX IF NOT EXISTS idx_ai_interactions_category_created ON ai_interactions(category, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_interactions_status_created ON ai_interactions(response_status, created_at);
