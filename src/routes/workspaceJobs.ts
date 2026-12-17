// src/routes/workspaceJobs.ts
import { Router } from "express";
import {
  getReconciledWorkspaceJob,
  getWorkspaceJob,
  getWorkspaceJobLog,
  postCancelWorkspaceJob,
  postWorkspaceJob,
} from "../controllers/workspaceJobsController.js";

export const workspaceJobsRouter = Router();

workspaceJobsRouter.post("/", postWorkspaceJob);
workspaceJobsRouter.get("/:id", getWorkspaceJob);
workspaceJobsRouter.get("/:id/output", getWorkspaceJobLog);
workspaceJobsRouter.get("/:id/reconcile", getReconciledWorkspaceJob);
workspaceJobsRouter.post("/:id/cancel", postCancelWorkspaceJob);
