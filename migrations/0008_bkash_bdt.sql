-- bKash (BDT ৳) auto transaction & top-up tracking
CREATE TABLE bkash_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount_bdt REAL NOT NULL,             -- amount user paid in BDT (৳)
  amount_usd INTEGER NOT NULL,          -- balance credited (micro-USD)
  bdt_per_usd REAL NOT NULL,            -- exchange rate locked at creation
  mode TEXT NOT NULL,                   -- 'checkout' | 'trx'
  status TEXT NOT NULL,                 -- 'pending' | 'paid' | 'rejected' | 'failed'
  bkash_payment_id TEXT UNIQUE,         -- bKash gateway paymentID (checkout mode)
  trx_id TEXT UNIQUE,                   -- bKash TrxID (prevents duplicate crediting)
  sender_number TEXT,                   -- customer bKash mobile number
  note TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX bkash_payments_user ON bkash_payments (user_id, id DESC);
CREATE INDEX bkash_payments_status ON bkash_payments (status, id DESC);
