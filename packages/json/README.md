# @otk/json

Use `parseJson` for complete JSON that must be valid, or `tryParseJson` when
invalid JSON is an expected input. `parseJsonRecord` accepts an existing object
or decodes a JSON object from a string.

For streams, `parseJsonIncremental` returns the decoded prefix and whether the
whole input is valid JSON. Use `createIncrementalJsonParser` to accumulate
deltas and read a cached result. A partial result is for preview only.
