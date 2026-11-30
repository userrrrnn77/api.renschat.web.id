// src/routes/me.ts

import { Router } from "express";
import { getEntitlements } from "../controllers/entitlementsController.js";
import { postClaimDonation } from "../controllers/donationsController.js";
import {
  requestExport,
  getExportStatus,
  getExportArtifact,
} from "../controllers/exportController.js";
import {
  requestAccountDeletion,
  getDeletionStatus,
} from "../controllers/deletionController.js";
import {
  exportLimiter,
  deletionLimiter,
} from "../middleware/rateLimit.js";
import {
  getPreferences,
  updatePreferences,
} from "../controllers/preferencesController.js";
import { getCostUsage, getUsage } from "../controllers/usageController.js";
import { claimDonationLimiter } from "../middleware/rateLimit.js";
import { z } from "zod";
import { getUserId } from "../middleware/auth.js";
import { UserModel } from "../models/User.js";

export const meRouter = Router();
const notesBody = z.object({
  notes: z
    .array(
      z.object({
        topic: z.string().trim().min(2).max(64),
        text: z.string().trim().min(1).max(240),
        expiresAt: z.string().datetime().optional(),
      }),
    )
    .max(24),
});
meRouter.get("/memory", async (_req, res) => {
  const user = await UserModel.findById(getUserId(res))
    .select("+savedNotes")
    .lean();
  res.setHeader("Cache-Control", "no-store");
  res.json({
    notes: (user?.savedNotes ?? []).filter(
      (n) => !n.expiresAt || n.expiresAt.getTime() > Date.now(),
    ),
  });
});
meRouter.put("/memory", async (req, res) => {
  const { notes } = notesBody.parse(req.body);
  const keyed = new Map(
    notes.map((n) => [
      n.topic.normalize("NFKC").toLowerCase(),
      {
        ...n,
        source: "user",
        expiresAt: n.expiresAt ? new Date(n.expiresAt) : undefined,
      },
    ]),
  );
  await UserModel.updateOne(
    { _id: getUserId(res) },
    { $set: { savedNotes: [...keyed.values()] } },
  );
  res.status(204).end();
});
meRouter.delete("/memory", async (_req, res) => {
  await UserModel.updateOne(
    { _id: getUserId(res) },
    { $unset: { savedNotes: 1 } },
  );
  res.status(204).end();
});

meRouter.get("/entitlements", getEntitlements);

meRouter.get("/preferences", getPreferences);
meRouter.put("/preferences", updatePreferences);
meRouter.get("/usage", getUsage);
meRouter.get("/usage/cost", getCostUsage);

// Phase 9 — ekspor data & penghapusan akun.
meRouter.post("/export", exportLimiter, requestExport);
meRouter.get("/export/:id", getExportStatus);
meRouter.post("/export/:id/artifact", exportLimiter, getExportArtifact);
meRouter.post("/delete", deletionLimiter, requestAccountDeletion);
meRouter.get("/delete/:id", getDeletionStatus);
