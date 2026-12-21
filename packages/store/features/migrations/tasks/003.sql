CREATE TABLE task_visibility (
  task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  close_revision INTEGER NOT NULL,
  closed INTEGER NOT NULL,
  reopen_session TEXT
);
