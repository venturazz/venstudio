-- Worker 0.34.0+: this machine's WebGL2 verdict behind the packs that draw with WebGL2 (`pack:blocky-story`,
-- `pack:voxel-build`). The probe is the same one `detectCapabilities` runs before withholding those packs, so a worker
-- whose Chromium cannot give a WebGL2 context reports *why* here instead of the portal only counting a missing pack.
-- Null for older workers and for any worker that has not reported it.
ALTER TABLE workers ADD COLUMN IF NOT EXISTS webgl_status jsonb;
