CREATE TABLE project_status_changes (
  user TEXT NOT NULL,
  directory TEXT NOT NULL,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY(user, directory)
) WITHOUT ROWID, STRICT;
