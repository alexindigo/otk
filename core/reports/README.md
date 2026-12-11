# Report bridge

`createReportBridge` translates adapter reports to the existing sink and
transcript publication. No adapter is wired to the bridge in this slice.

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
