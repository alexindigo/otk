CREATE TABLE program_containers (
  program TEXT PRIMARY KEY,
  container INTEGER NOT NULL CHECK (container IN (0, 1)),
  template TEXT NOT NULL CHECK (length(template) > 0)
) STRICT;
