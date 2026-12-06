import mongoose, {
  Schema,
  Types,
  type InferSchemaType,
  type Model,
} from "mongoose";

const sessionSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    title: { type: String, default: "New Chat", trim: true },
    titleAuto: { type: Boolean, default: true },
    summary: { type: String, default: "" },
    summaryUpToMessageId: {
      type: Types.ObjectId,
      ref: "Message",
      default: null,
    },
    memoryEpisodes: {
      type: [
        new Schema(
          {
            topic: { type: String, required: true },
            summary: { type: String, required: true },
            messageStartId: {
              type: Types.ObjectId,
              ref: "Message",
              default: null,
            },
            messageEndId: {
              type: Types.ObjectId,
              ref: "Message",
              default: null,
            },
            turnCount: { type: Number, default: 0, min: 0 },
            updatedAt: { type: Date, default: () => new Date() },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    pinned: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
    lastMessageAt: { type: Date, default: () => new Date() },
    // Phase 8A — project scope. Null = sesi tanpa project (perilaku
    // sesi lama). Tidak di-index: query by-id sudah via _id.
    projectId: {
      type: Types.ObjectId,
      ref: "Project",
      default: null,
    },
    firstRequestId: { type: String, default: null },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

sessionSchema.index({ userId: 1, lastMessageAt: -1 });
sessionSchema.index(
  { userId: 1, firstRequestId: 1 },
  {
    unique: true,
    partialFilterExpression: { firstRequestId: { $type: "string" } },
  },
);

export type ISession = InferSchemaType<typeof sessionSchema>;

export const SessionModel: Model<ISession> =
  (mongoose.models.Session as Model<ISession>) ??
  mongoose.model<ISession>("Session", sessionSchema);
