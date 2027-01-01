-- EFORCE mining & admin API balance pool tracking
ALTER TABLE users ADD COLUMN mining_balance REAL NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN mining_started_at INTEGER;
ALTER TABLE users ADD COLUMN mining_total_earned REAL NOT NULL DEFAULT 0;

ALTER TABLE orders ADD COLUMN api_deducted INTEGER NOT NULL DEFAULT 0;

CREATE TABLE mining_withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount_eforce REAL NOT NULL,
  amount_usd INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'approved' | 'rejected'
  note TEXT,
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);
CREATE INDEX mining_withdrawals_user ON mining_withdrawals (user_id, id DESC);
CREATE INDEX mining_withdrawals_status ON mining_withdrawals (status, id DESC);
