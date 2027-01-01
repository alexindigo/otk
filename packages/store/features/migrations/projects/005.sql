ALTER TABLE projects ADD COLUMN policy TEXT CHECK (policy IS NULL OR policy IN ('active', 'inactive'));
UPDATE projects SET policy = 'inactive' WHERE inactive = 1;
