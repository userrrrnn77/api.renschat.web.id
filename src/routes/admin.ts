// backend/src/routes/admin.ts
import { Router } from "express";
import {
  getAdminFlag,
  listAdminFlags,
  putAdminFlag,
} from "../controllers/adminFlagsController.js";

export const adminRouter = Router();

adminRouter.get("/flags", listAdminFlags);
adminRouter.get("/flags/:key", getAdminFlag);
adminRouter.put("/flags/:key", putAdminFlag);
