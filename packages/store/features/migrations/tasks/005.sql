INSERT OR IGNORE INTO task_versions(directory, version)
SELECT DISTINCT directory, 1 FROM tasks;
