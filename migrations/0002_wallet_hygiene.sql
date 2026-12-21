-- Wallet token hygiene: "does this wallet keep company with scam tokens?"
--
-- wallet_tokens  = the tokens a followed wallet bought (the monitor writes a row for every buy it sees; Mobula history adds more)
-- token_hygiene  = one verdict per token contract (clean | risky | scam | unknown), shared by all wallets
-- wallets.hyg_*  = the result for a wallet: hyg_state is NULL for a wallet that was followed before this check existed
--                  (it keeps being copied while its history builds up), 'pending' = not enough tokens judged yet,
--                  'ok' = enough clean tokens, 'bad' = too many scam / risky tokens (the wallet is dropped)

CREATE TABLE wallet_tokens (
  wallet        TEXT NOT NULL,
  token         TEXT NOT NULL,
  symbol        TEXT,
  source        TEXT NOT NULL DEFAULT 'monitor',   -- monitor | mobula
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  buys          INTEGER NOT NULL DEFAULT 1,
  pnl_usd       REAL,                              -- realised profit on this token when the source knows it (Mobula)
  PRIMARY KEY (wallet, token)
);
CREATE INDEX idx_wallet_tokens_seen ON wallet_tokens (wallet, last_seen_at);
CREATE INDEX idx_wallet_tokens_token ON wallet_tokens (token);

CREATE TABLE token_hygiene (
  token      TEXT PRIMARY KEY,
  symbol     TEXT,
  level      TEXT NOT NULL,                        -- clean | risky | scam | unknown
  reasons    TEXT NOT NULL DEFAULT '[]',
  checked_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0            -- how often GoPlus had no data yet (level unknown)
);

ALTER TABLE wallets ADD COLUMN hyg_state   TEXT;
ALTER TABLE wallets ADD COLUMN hyg_checked INTEGER;
ALTER TABLE wallets ADD COLUMN hyg_clean   INTEGER;
ALTER TABLE wallets ADD COLUMN hyg_risky   INTEGER;
ALTER TABLE wallets ADD COLUMN hyg_scam    INTEGER;
ALTER TABLE wallets ADD COLUMN hyg_at      INTEGER;
