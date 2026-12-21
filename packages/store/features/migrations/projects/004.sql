-- Old alias transfers could leave root pointing outside the surviving row.
UPDATE project_order AS p
SET root = (SELECT a.directory FROM project_order_aliases a
            WHERE a.user = p.user AND a.id = p.id ORDER BY a.ordinal, a.directory LIMIT 1),
    repo = NULL
WHERE NOT EXISTS (SELECT 1 FROM project_order_aliases a
                  WHERE a.user = p.user AND a.id = p.id AND a.directory = p.root)
  AND EXISTS (SELECT 1 FROM project_order_aliases a WHERE a.user = p.user AND a.id = p.id);
