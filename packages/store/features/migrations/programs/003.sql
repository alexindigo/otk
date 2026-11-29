CREATE TABLE execution_policy (
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('program', 'project', 'other')),
  scope_id TEXT NOT NULL CHECK (length(scope_id) > 0 AND (scope_kind <> 'other' OR scope_id = 'other')),
  mode TEXT NOT NULL CHECK (mode IN ('inherit', 'host', 'container')),
  template TEXT CHECK (length(template) > 0),
  updated INTEGER NOT NULL,
  CHECK (mode <> 'container' OR template IS NOT NULL),
  PRIMARY KEY (scope_kind, scope_id)
) STRICT;

INSERT INTO execution_policy (scope_kind, scope_id, mode, template, updated)
SELECT CASE program WHEN 'other' THEN 'other' ELSE 'program' END,
       program, CASE container WHEN 1 THEN 'container' ELSE 'host' END,
       template, 0
FROM program_containers;

DROP TABLE program_containers;
