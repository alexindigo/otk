-- Durable digest marks: the highest digested native message seq and the
-- native event_sequence the digest reflects. NULL means unknown (rewind).
ALTER TABLE opcv2_transcript_scan ADD COLUMN head_seq INTEGER;
ALTER TABLE opcv2_transcript_scan ADD COLUMN event_seq INTEGER;
