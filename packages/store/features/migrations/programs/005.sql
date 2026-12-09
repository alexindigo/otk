CREATE TABLE container_paths (
  instance TEXT NOT NULL,
  field TEXT NOT NULL CHECK(field IN ('mounts','shared','readonly')),
  path TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('add','remove')),
  updated INTEGER NOT NULL,
  PRIMARY KEY(instance, field, path)
);

CREATE TABLE container_path_defaults (
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('program','project','other')),
  scope_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK(field IN ('mounts','shared','readonly')),
  path TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('add','remove')),
  updated INTEGER NOT NULL,
  PRIMARY KEY(scope_kind, scope_id, field, path)
);

CREATE TRIGGER drop_program_path_defaults_after_delete AFTER DELETE ON programs
BEGIN
  DELETE FROM container_path_defaults WHERE scope_kind = 'program' AND scope_id = OLD.id;
END;

CREATE TRIGGER drop_program_path_defaults_after_dismiss AFTER UPDATE OF dismissed ON programs
WHEN NEW.dismissed = 1 AND OLD.dismissed = 0
BEGIN
  DELETE FROM container_path_defaults WHERE scope_kind = 'program' AND scope_id = OLD.id;
END;
