-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE provider_signins (
  instance TEXT NOT NULL,
  provider TEXT NOT NULL,
  method TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  PRIMARY KEY (instance, provider, method)
) STRICT;
