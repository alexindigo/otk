-- A sparse extension of the project record: no row means no chosen program.
-- Legacy explicit Other (NULL) now follows automatic grouping (D129).
ALTER TABLE program_members RENAME TO legacy_program_members;
CREATE TABLE program_members (
  user TEXT NOT NULL,
  project TEXT NOT NULL,
  program TEXT NOT NULL,
  PRIMARY KEY(user, project)
);
INSERT INTO program_members(user, project, program)
SELECT user, project, program FROM legacy_program_members WHERE program IS NOT NULL;
DROP TABLE legacy_program_members;
CREATE INDEX program_members_program ON program_members(user, program);
