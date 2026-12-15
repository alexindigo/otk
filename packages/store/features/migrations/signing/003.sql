-- A scope's existing key stays its default. Legacy rows therefore mean a singleton set.
ALTER TABLE signing_policy ADD COLUMN allowed TEXT;
