-- Rebind delivery joins under the qualifying-idle contract so rows bound to
-- trailing empty succeeded idles re-bind to the canonical terminal run.
DELETE FROM opcv2_delivery;
DELETE FROM opcv2_delivery_scan;
