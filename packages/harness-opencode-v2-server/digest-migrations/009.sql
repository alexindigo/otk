CREATE TABLE opcv2_transcript_image (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  part_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER,
  path TEXT,
  tool TEXT,
  agent TEXT,
  text TEXT,
  created INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY(session_id,message_id,part_key)
);
CREATE INDEX opcv2_transcript_image_order ON opcv2_transcript_image(session_id,source,seq,message_id,part_key);

-- Older headers never recorded image facts; restart their cursor but keep their summaries.
UPDATE opcv2_transcript_scan SET complete=0,exhausted=0,source=NULL;
