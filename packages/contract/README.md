# `@otk/contract`

Adapter-neutral contract types and known values from draft 9. This package
defines registration, lifecycle, context, call context, failures, identities,
and the execution environment view. It has no runtime implementation and no
production dependencies. The report port is an opaque placeholder until step 1.

These are not browser wire types. Readers tolerate unknown fields and consult
the documented fallbacks for open value sets. Detect optional members before
calling them.
