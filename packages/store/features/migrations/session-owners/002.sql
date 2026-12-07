ALTER TABLE session_owners ADD COLUMN owner_kind TEXT
  CHECK (owner_kind IN ('host-default', 'host-custom', 'container-default', 'container-custom'));
ALTER TABLE session_owners ADD COLUMN owner_source TEXT;
