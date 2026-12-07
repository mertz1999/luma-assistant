import { Router, type Request, type Response } from "express";
import { projectApiError } from "./project-api.js";
import { syncPushSchema, syncDeviceSchema } from "@luma/shared";
import type { SyncStore } from "./sync-store.js";

// HTTP surface of the sync protocol. A peer either pulls our events (GET /events) or pushes its
// own (POST /apply); both directions are incremental and idempotent. The transport/auth between
// Desktop and Cloud rides on the existing authenticated connection.
export function createSyncRouter(store: SyncStore, selfDeviceId: string): Router {
  const router = Router();
  const route = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    try { res.json({ ok: true, data: fn(req) }); } catch (error) { projectApiError(error, res); }
  };
  router.get("/sync/status", route(() => ({ deviceId: selfDeviceId, latestSeq: store.latestSeq(), devices: store.listDevices(), openConflicts: store.listConflicts("open").length })));
  router.post("/sync/register", route(req => ({ device: store.registerDevice(syncDeviceSchema.parse(req.body)) })));
  router.get("/sync/events", route(req => ({ deviceId: selfDeviceId, events: store.eventsSince(Number(req.query.since) || 0, Number(req.query.limit) || 500), latestSeq: store.latestSeq() })));
  router.post("/sync/apply", route(req => {
    const { deviceId, events } = syncPushSchema.parse(req.body);
    store.touchDevice(deviceId);
    const summary = { applied: 0, conflicts: 0, noop: 0, stale: 0 };
    for (const event of events) {
      const outcome = store.applyRemote(event);
      if (outcome === "applied") summary.applied++; else if (outcome === "conflict") summary.conflicts++; else if (outcome === "noop") summary.noop++; else summary.stale++;
    }
    return summary;
  }));
  router.get("/sync/conflicts", route(req => ({ conflicts: store.listConflicts(req.query.status === "resolved" ? "resolved" : "open") })));
  router.post("/sync/conflicts/:id/resolve", route(req => {
    const choice = req.body?.choice === "remote" ? "remote" : "local";
    store.resolveConflict(req.params.id, choice, selfDeviceId);
    return { ok: true, choice };
  }));
  return router;
}
