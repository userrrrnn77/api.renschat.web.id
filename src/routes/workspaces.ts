// src/routes/workspaces.ts
//
// Phase 1 — wiring saja. Logika di `controllers/workspacesController.ts`.
import { Router } from "express";
import {
  getWorkspaceStatusHandler,
  postWorkspaceClose,
  postWorkspaceDiscard,
} from "../controllers/workspacesController.js";
import { getWorkspaceExportZip } from "../controllers/workspaceExportController.js";
import {
  getSessionWorkspaceFiles,
  getSessionWorkspaceJobs,
  postSessionPublish,
  postSessionSaveToProject,
} from "../controllers/workspaceSessionController.js";

export const workspacesRouter = Router();

workspacesRouter.get("/:sessionId/status", getWorkspaceStatusHandler);
workspacesRouter.get("/:sessionId/files", getSessionWorkspaceFiles);
workspacesRouter.get("/:sessionId/jobs", getSessionWorkspaceJobs);
workspacesRouter.post("/:sessionId/close", postWorkspaceClose);
workspacesRouter.post("/:sessionId/discard", postWorkspaceDiscard);
workspacesRouter.post("/:sessionId/publish", postSessionPublish);
workspacesRouter.post(
  "/:sessionId/save-to-project",
  postSessionSaveToProject,
);
workspacesRouter.get("/:sessionId/export.zip", getWorkspaceExportZip);
