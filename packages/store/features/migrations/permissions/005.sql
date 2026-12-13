-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE permission_activity_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request TEXT NOT NULL,
  reply TEXT NOT NULL CHECK(reply IN ('once','always','reject','option')),
  source TEXT NOT NULL CHECK(source IN ('manual','auto')),
  owner TEXT,
  message TEXT,
  time INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('started','confirmed','failed')),
  error TEXT,
  failure TEXT,
  rule TEXT
);
INSERT INTO permission_activity_v5(id,session,request_id,request,reply,source,owner,message,time,outcome,error,failure,rule)
SELECT id,session,request_id,request,reply,source,owner,message,time,outcome,error,failure,rule FROM permission_activity;

-- IDs already handed to callers must stay retired even if their rows are gone.
INSERT INTO sqlite_sequence(name,seq)
SELECT 'permission_activity_v5',seq FROM sqlite_sequence
WHERE name='permission_activity' AND NOT EXISTS (
  SELECT 1 FROM sqlite_sequence WHERE name='permission_activity_v5'
);
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE((
  SELECT seq FROM sqlite_sequence WHERE name='permission_activity'
),0)) WHERE name='permission_activity_v5';

DROP TABLE permission_activity;
ALTER TABLE permission_activity_v5 RENAME TO permission_activity;
CREATE INDEX permission_activity_session ON permission_activity(session,id DESC);
CREATE INDEX permission_activity_request ON permission_activity(session,request_id,outcome);
