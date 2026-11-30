// backend/src/models/Project.ts
//
// Phase 8A — project scope. Satu user boleh punya banyak project.
// Sesi lama tanpa projectId tetap bekerja: coordinator fallback ke
// session scope (summary + manifest).
import mongoose, {
  Schema,
  Types,
  type InferSchemaType,
  type Model,
} from "mongoose";

const projectSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, default: "", maxlength: 2000 },
    stack: { type: [String], default: undefined },
    runtime: { type: String, default: "" },
    instructions: { type: [String], default: undefined },
    knownScope: { type: [String], default: undefined },
    archived: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// Listing by user, urut terbaru.
projectSchema.index({ userId: 1, archived: 1, updatedAt: -1 });

export type IProject = InferSchemaType<typeof projectSchema>;

export const ProjectModel: Model<IProject> =
  (mongoose.models.Project as Model<IProject>) ??
  mongoose.model<IProject>("Project", projectSchema);
