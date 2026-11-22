import mongoose, { Schema } from "mongoose";

const schema = new Schema({
  _id: { type: String, required: true },
  sessionId: { type: String, required: true, index: true },
  userId: { type: String, required: true },
  messageId: { type: String, required: true },
  question: { type: String, required: true },
  multi: { type: Boolean, required: true },
  options: [{ _id: false, label: String, value: String }],
  answer: { type: [String], default: undefined },
  state: {
    type: String,
    enum: ["waiting", "answered", "aborted"],
    required: true,
  },
  expiresAt: { type: Date, required: true },
  purgeAt: { type: Date, required: true, expires: 0 },
});

type Question = mongoose.InferSchemaType<typeof schema>;

export const TurnQuestionModel =
  (mongoose.models.TurnQuestion as mongoose.Model<Question> | undefined) ??
  mongoose.model<Question>("TurnQuestion", schema);
