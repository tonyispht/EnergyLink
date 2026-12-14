CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, tz TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, orbs INTEGER NOT NULL DEFAULT 0,
  track INTEGER NOT NULL DEFAULT 0, last_day TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'core', style TEXT NOT NULL DEFAULT 'neon', owned TEXT NOT NULL DEFAULT '["core","neon"]',
  recovery_hash TEXT NOT NULL, is_owner INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE credentials (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL DEFAULT '[]');
CREATE INDEX idx_credentials_user ON credentials(user_id);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE challenges (id TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', expires_at INTEGER NOT NULL);
-- world 0 is the real game; world 1 is the owner's private test world.
CREATE TABLE balls (id INTEGER PRIMARY KEY AUTOINCREMENT, world INTEGER NOT NULL, c INTEGER NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, owner INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX idx_balls_cell ON balls(world, c);
CREATE INDEX idx_balls_owner ON balls(owner, world);
CREATE TABLE links (id INTEGER PRIMARY KEY AUTOINCREMENT, world INTEGER NOT NULL, owner INTEGER NOT NULL, a INTEGER NOT NULL, b INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(a, b));
CREATE INDEX idx_links_b ON links(b);
CREATE TABLE link_cells (world INTEGER NOT NULL, c INTEGER NOT NULL, link_id INTEGER NOT NULL, PRIMARY KEY (world, c, link_id)) WITHOUT ROWID;
CREATE INDEX idx_link_cells_link ON link_cells(link_id);
CREATE TABLE fields (id INTEGER PRIMARY KEY AUTOINCREMENT, world INTEGER NOT NULL, owner INTEGER NOT NULL, b1 INTEGER NOT NULL, b2 INTEGER NOT NULL, b3 INTEGER NOT NULL, area_ha REAL NOT NULL, created_at INTEGER NOT NULL, UNIQUE(b1, b2, b3));
CREATE INDEX idx_fields_b2 ON fields(b2);
CREATE INDEX idx_fields_b3 ON fields(b3);
CREATE TABLE field_cells (world INTEGER NOT NULL, c INTEGER NOT NULL, field_id INTEGER NOT NULL, PRIMARY KEY (world, c, field_id)) WITHOUT ROWID;
CREATE INDEX idx_field_cells_field ON field_cells(field_id);
-- A counter per area lets an idle poll answer "nothing changed" after reading only a few rows.
CREATE TABLE regions (world INTEGER NOT NULL, c INTEGER NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (world, c)) WITHOUT ROWID;
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
INSERT INTO meta VALUES ('link_v', '0');
CREATE TABLE actions (user_id INTEGER PRIMARY KEY, id TEXT NOT NULL, world INTEGER NOT NULL, type TEXT NOT NULL, ball_id INTEGER, lat REAL NOT NULL, lng REAL NOT NULL, started_at INTEGER NOT NULL, last_tick INTEGER NOT NULL);
-- Last known position: used for speed checks and 1 mile alerts, never shown to anyone, removed after 24 hours.
CREATE TABLE presence (user_id INTEGER NOT NULL, world INTEGER NOT NULL, c INTEGER NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, acc REAL NOT NULL, at INTEGER NOT NULL, plat REAL NOT NULL, plng REAL NOT NULL, pat INTEGER NOT NULL, PRIMARY KEY (user_id, world));
CREATE INDEX idx_presence_cell ON presence(world, c);
CREATE TABLE push_subs (endpoint TEXT PRIMARY KEY, user_id INTEGER NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX idx_push_user ON push_subs(user_id);
CREATE TABLE events (kind TEXT NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX idx_events ON events(kind, who, at);
CREATE TABLE visitors (id TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL);
CREATE TABLE visits (n INTEGER PRIMARY KEY AUTOINCREMENT, visitor TEXT NOT NULL, at INTEGER NOT NULL, is_new INTEGER NOT NULL, source TEXT NOT NULL DEFAULT '');
CREATE INDEX idx_visits_at ON visits(at);
