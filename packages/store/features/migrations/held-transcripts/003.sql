-- SPDX-License-Identifier: LGPL-3.0-only
-- Native's own verdict that a session does not exist, beside an accepted
-- deletion. Positive native evidence clears it with a new generation.
ALTER TABLE session_directory_generations
  ADD COLUMN missing INTEGER NOT NULL DEFAULT 0 CHECK (missing IN (0, 1));
