// src/routes/memory.ts
import { Router } from "express";
import {
  deleteAllMemory,
  deleteMemory,
  listMemory,
  upsertMemory,
} from "../controllers/memoryController.js";

export const memoryRouter = Router();

memoryRouter.get("/", listMemory);
memoryRouter.post("/", upsertMemory);
memoryRouter.delete("/", deleteAllMemory);
memoryRouter.delete("/:noteId", deleteMemory);
