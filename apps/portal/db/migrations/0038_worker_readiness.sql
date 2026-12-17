-- Evidence-based worker readiness (0.43.0).
--
-- Until this column existed, a worker that had enrolled and was calling claim read as ready — even with a browser that
-- drew black, packs that never arrived, or nothing that starts its agent. The worker now sends what it proved about
-- itself (the render probes that passed, the WebGL2 verdict, the wake it can see, and a refusal it exercised), and the
-- portal decides `ready` / `degraded` / `provisioning` from that evidence rather than from "it is online".

ALTER TABLE workers ADD COLUMN readiness jsonb;