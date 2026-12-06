-- SPDX-License-Identifier: LGPL-3.0-only
-- A notice dismissal is stored on its cause: the generation of the missing
-- verdict the person dismissed. A later verdict alerts again.
ALTER TABLE session_directory_generations ADD COLUMN acknowledged INTEGER;
