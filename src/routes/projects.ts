// backend/src/routes/projects.ts
import { Router } from "express";
import {
  createProject,
  deleteProject,
  getProject,
  listProjectFiles,
  listProjects,
  patchProject,
} from "../controllers/projectsController.js";

export const projectsRouter = Router();

projectsRouter.get("/", listProjects);
projectsRouter.post("/", createProject);
projectsRouter.get("/:id/files", listProjectFiles);
projectsRouter.get("/:id", getProject);
projectsRouter.patch("/:id", patchProject);
projectsRouter.delete("/:id", deleteProject);
