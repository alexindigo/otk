# Report bridge

`createReportBridge` translates adapter reports to the existing sink and
transcript publication. `hostContractAdapter` uses the bridge to run Antigravity
in existing container profiles. It detaches when the container stops and checks
dependencies again on the next start. OpenCode remains the default.

Adapter choices are saved in Settings and take effect when OTK restarts. Fresh
installs have every adapter off. Set `[adapters] override = true` and provide an
`enabled` list of registered kinds to lock the choices in configuration. An
explicit empty list with override enabled forces all adapters off. The matching
environment variables are `OTK_ADAPTERS_OVERRIDE` and `OTK_ADAPTERS_ENABLED`.

- The caller supplies the current start generation. Stream IDs are scoped to
  this bridge and prior-generation reports are ignored with a diagnostic.
- An in-stream transcript snapshot is the cut. Text bodies use the existing
  renderer and first appends use the part identity from a snapshot or upsert. An
  unrecognized part or discontinuous append asks for a transcript re-read.
- Request pulls are OTK calls. Mark their cut before calling the list capability
  and reconcile the result with `applyPulledRequests`; live upserts and removals
  after that cut win. An in-stream request completion has its own cut.
- Native prompt delivery facts stay separate from publication diagnostics.
  `deliveryFor` reads the last fact for a correlation in the session's active
  stream, capped at 256 correlations per session.
