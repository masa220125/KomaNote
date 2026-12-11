CREATE TABLE IF NOT EXISTS classrooms (
  id TEXT PRIMARY KEY,
  admin_key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  teacher_name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  address TEXT DEFAULT '',
  invoice_no TEXT DEFAULT '',
  bank_info TEXT DEFAULT '',
  cancel_hours INTEGER DEFAULT 3,
  ticket_valid_days INTEGER DEFAULT 60,
  monthly_ticket_limit INTEGER DEFAULT 2,
  annual_target_lessons INTEGER DEFAULT 42,
  is_pro INTEGER DEFAULT 0,
  license_key TEXT DEFAULT '',
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS guardian_links (
  token TEXT PRIMARY KEY,
  classroom_id TEXT NOT NULL,
  family_key TEXT NOT NULL,
  pin TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guardian_classroom ON guardian_links(classroom_id);
