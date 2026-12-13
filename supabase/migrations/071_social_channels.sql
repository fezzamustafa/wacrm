-- ============================================================
-- 071: Facebook Messenger + Instagram DM channels
--
-- Adds two more inbound/outbound channels next to WhatsApp, so the
-- same Inbox, contacts, automations, Flows and AI agent serve all three.
-- Strictly additive: no existing column or constraint changes meaning.
--
--   social_channels        one row per connected Messenger Page or
--                          Instagram professional account. Holds the
--                          (encrypted) Page access token used to send.
--   contacts.messenger_psid / instagram_igsid / instagram_username
--                          Page-scoped / Instagram-scoped sender ids.
--                          A Messenger or Instagram person is their own
--                          contact row (phone = ''), the same way a
--                          BSUID-only WhatsApp sender is (migration 040).
--   conversations.channel  which channel the thread runs on. Defaults
--                          to 'whatsapp', so every existing row and every
--                          existing insert path keeps its behaviour.
--
-- Designed so keyword-on-comment private replies (FB/IG "comment to
-- DM") can be added later: the Page token, Page id and IG account id a
-- comment webhook needs are all on social_channels already.
-- ============================================================

CREATE TABLE IF NOT EXISTS social_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Admin who connected it. Audit column + NOT NULL FK owner for the
  -- contact / conversation rows the webhook creates (mirrors
  -- whatsapp_config.user_id).
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('messenger', 'instagram')),
  -- The id Meta puts in `entry[].id` of a webhook delivery: the Page id
  -- for Messenger, the Instagram professional account id for Instagram.
  external_id TEXT NOT NULL,
  -- The Facebook Page that sends. Same as external_id for Messenger; the
  -- linked Page for Instagram (Instagram DMs are sent through it).
  page_id TEXT NOT NULL,
  name TEXT,
  username TEXT,
  -- AES-GCM ciphertext (src/lib/whatsapp/encryption.ts) of the Page
  -- access token.
  access_token TEXT NOT NULL,
  -- AES-GCM ciphertext of the webhook verify token. The same value is
  -- stored on both rows of an account.
  verify_token TEXT,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected')),
  connected_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- A Page / IG account can belong to one CRM account only, otherwise
  -- an inbound message would have two homes.
  UNIQUE (channel, external_id),
  -- One Page and one Instagram account per CRM account (keeps the
  -- settings screen simple; lift later if needed).
  UNIQUE (account_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_social_channels_account ON social_channels(account_id);

-- Server-only. Tokens never reach the browser: the settings API route
-- reads this table with the service role after an admin role check and
-- returns only non-secret fields. RLS on with no policies + revoked
-- grants = no access for anon / authenticated.
ALTER TABLE social_channels ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON social_channels FROM anon, authenticated;

-- ------------------------------------------------------------
-- contacts: Messenger / Instagram identities
-- ------------------------------------------------------------
ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS messenger_psid TEXT,
  ADD COLUMN IF NOT EXISTS instagram_igsid TEXT,
  ADD COLUMN IF NOT EXISTS instagram_username TEXT;

COMMENT ON COLUMN contacts.messenger_psid IS
  'Messenger Page-scoped user id (PSID). Inbound lookup + send key for Messenger.';
COMMENT ON COLUMN contacts.instagram_igsid IS
  'Instagram-scoped user id (IGSID). Inbound lookup + send key for Instagram DMs.';
COMMENT ON COLUMN contacts.instagram_username IS
  'Instagram handle without the @. Display only; never an identity key.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_account_messenger_psid
  ON contacts (account_id, messenger_psid)
  WHERE messenger_psid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_account_instagram_igsid
  ON contacts (account_id, instagram_igsid)
  WHERE instagram_igsid IS NOT NULL;

-- ------------------------------------------------------------
-- conversations.channel
-- ------------------------------------------------------------
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversations_channel_check'
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_channel_check
      CHECK (channel IN ('whatsapp', 'messenger', 'instagram'));
  END IF;
END $$;

-- Any path that opens a conversation without naming the channel (the
-- Contact detail "send" button, the public API) gets the right one for
-- a contact that has no WhatsApp identity but does have a Messenger or
-- Instagram id. Keeps upstream insert code untouched.
CREATE OR REPLACE FUNCTION conversations_infer_channel()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c RECORD;
BEGIN
  IF NEW.channel IS DISTINCT FROM 'whatsapp' THEN
    RETURN NEW;
  END IF;
  SELECT phone, wa_user_id, messenger_psid, instagram_igsid
    INTO c
    FROM contacts
    WHERE id = NEW.contact_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF COALESCE(c.phone, '') = '' AND c.wa_user_id IS NULL THEN
    IF c.messenger_psid IS NOT NULL THEN
      NEW.channel := 'messenger';
    ELSIF c.instagram_igsid IS NOT NULL THEN
      NEW.channel := 'instagram';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_conversations_infer_channel ON conversations;
CREATE TRIGGER trg_conversations_infer_channel
  BEFORE INSERT ON conversations
  FOR EACH ROW EXECUTE FUNCTION conversations_infer_channel();

CREATE INDEX IF NOT EXISTS idx_conversations_account_channel
  ON conversations (account_id, channel);

-- ------------------------------------------------------------
-- redeem_invitation: a connected Page / Instagram account counts as
-- account data, so joining another account never silently cascades it
-- away. Copied verbatim from migration 047 with one added line.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM social_channels WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
