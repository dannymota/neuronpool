ALTER TABLE hosts ADD COLUMN prev_sign_pubkey TEXT;
ALTER TABLE hosts ADD COLUMN prev_seal_pubkey TEXT;
ALTER TABLE hosts ADD COLUMN prev_key_valid_until INTEGER;
