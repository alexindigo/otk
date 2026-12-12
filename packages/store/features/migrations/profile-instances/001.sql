-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE profile_instances (
    profile TEXT NOT NULL,
    slot TEXT NOT NULL,
    instance TEXT NOT NULL UNIQUE,
    created INTEGER NOT NULL,
    PRIMARY KEY(profile, slot)
);
