# `@otk/contract`

Adapter-neutral contract types and known values from draft 9. This package
defines registration, lifecycle, context, call context, failures, identities,
the execution environment view, the report port and facts, and the worker
reader. It has no runtime implementation and no production dependencies.

These are not browser wire types. Readers tolerate unknown fields and consult
the documented fallbacks for open value sets. Detect optional members before
calling them.
