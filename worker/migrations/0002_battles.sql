CREATE TABLE battles (ball_id INTEGER PRIMARY KEY, drained REAL NOT NULL, at INTEGER NOT NULL);
CREATE INDEX actions_ball ON actions(ball_id);
