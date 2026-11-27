import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import mongoose, { Types } from "mongoose";

const URI = process.env.MONGODB_URI ?? process.env.MONGO_URI;
const suite = URI ? describe : describe.skip;

if (!URI) {
  console.warn(
    "MONGODB_URI not set; skipping credits.service integration tests",
  );
}

suite("credits.service idempotency", () => {
  let UserModel: typeof import("../models/User.js").UserModel;
  let CreditLedgerModel: typeof import("../models/CreditLedger.js").CreditLedgerModel;
  let GenerationJobModel: typeof import("../models/GenerationJob.js").GenerationJobModel;
  let consumeCredit: typeof import("./credits.service.js").consumeCredit;
  let refundJobCredits: typeof import("./credits.service.js").refundJobCredits;
  let buildConsumeOperationId: typeof import("./credits.service.js").buildConsumeOperationId;
  let buildRefundOperationId: typeof import("./credits.service.js").buildRefundOperationId;

  beforeAll(async () => {
    await mongoose.connect(URI!);
    ({ UserModel } = await import("../models/User.js"));
    ({ CreditLedgerModel } = await import("../models/CreditLedger.js"));
    ({ GenerationJobModel } = await import("../models/GenerationJob.js"));
    ({
      consumeCredit,
      refundJobCredits,
      buildConsumeOperationId,
      buildRefundOperationId,
    } = await import("./credits.service.js"));
    await CreditLedgerModel.syncIndexes();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  async function makeUser(
    imageCredits: number,
    videoCredits: number,
  ): Promise<Types.ObjectId> {
    const u = await UserModel.create({
      email: `t-${new Types.ObjectId().toString()}@x.test`,
      name: "T",
      credits: { imageFlux3: imageCredits, videoCosmos: videoCredits },
    });
    return u._id as Types.ObjectId;
  }

  function readBalance(id: Types.ObjectId) {
    return UserModel.findById(id).select({ credits: 1 }).lean();
  }

  it("double submit consume yields one debit and one ledger", async () => {
    const userId = await makeUser(5, 0);
    const jobId = new Types.ObjectId().toString();
    const opId = buildConsumeOperationId(jobId, "imageFlux3");
    const [a, b] = await Promise.all([
      consumeCredit(userId, "imageFlux3", jobId, opId),
      consumeCredit(userId, "imageFlux3", jobId, opId),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    const user = await readBalance(userId);
    expect(user?.credits?.imageFlux3).toBe(4);
    const ledgers = await CreditLedgerModel.find({ operationId: opId }).lean();
    expect(ledgers.length).toBe(1);
    expect(ledgers[0]?.status).toBe("applied");
  });

  it("insufficient balance marks operation failed", async () => {
    const userId = await makeUser(0, 0);
    const jobId = new Types.ObjectId().toString();
    const opId = buildConsumeOperationId(jobId, "imageFlux3");
    const ok = await consumeCredit(userId, "imageFlux3", jobId, opId);
    expect(ok).toBe(false);
    const ledgers = await CreditLedgerModel.find({ operationId: opId }).lean();
    expect(ledgers.length).toBe(1);
    expect(ledgers[0]?.status).toBe("failed");
    const user = await readBalance(userId);
    expect(user?.credits?.imageFlux3 ?? 0).toBe(0);
  });

  it("retry after partial-apply marker still yields one effect", async () => {
    const userId = await makeUser(3, 0);
    const jobId = new Types.ObjectId().toString();
    const opId = buildConsumeOperationId(jobId, "imageFlux3");

    // Simulate crash: manually insert "applying" state and apply user debit+marker
    await CreditLedgerModel.create({
      userId,
      operationId: opId,
      status: "applying",
      path: "credits.imageFlux3",
      amount: -1,
      delta: { imageFlux3: -1, videoCosmos: 0 },
      reason: "consume",
      refType: "job",
      refId: jobId,
    });
    await UserModel.updateOne(
      { _id: userId },
      {
        $inc: { "credits.imageFlux3": -1 },
        $push: { recentCreditOps: opId },
      },
    );

    const ok = await consumeCredit(userId, "imageFlux3", jobId, opId);
    expect(ok).toBe(true);
    const user = await readBalance(userId);
    expect(user?.credits?.imageFlux3).toBe(2);
    const ledgers = await CreditLedgerModel.find({ operationId: opId }).lean();
    expect(ledgers.length).toBe(1);
    expect(ledgers[0]?.status).toBe("applied");
  });

  it("refund retry is idempotent", async () => {
    const userId = await makeUser(0, 0);
    const jobId = new Types.ObjectId();
    await GenerationJobModel.create({
      _id: jobId,
      userId,
      sessionId: new Types.ObjectId(),
      messageId: new Types.ObjectId(),
      kind: "image",
      engine: "flux3",
      status: "failed",
      params: {},
      creditCost: { imageFlux3: 2, videoCosmos: 0 },
      refunded: false,
      attempts: 1,
      queuedAt: new Date(),
    });
    const opId = buildRefundOperationId(jobId.toString());
    await Promise.all([
      refundJobCredits({
        _id: jobId,
        userId,
        creditCost: { imageFlux3: 2, videoCosmos: 0 },
      }),
      refundJobCredits({
        _id: jobId,
        userId,
        creditCost: { imageFlux3: 2, videoCosmos: 0 },
      }),
    ]);
    const user = await readBalance(userId);
    expect(user?.credits?.imageFlux3).toBe(2);
    const ledgers = await CreditLedgerModel.find({ operationId: opId }).lean();
    expect(ledgers.length).toBe(1);
    expect(ledgers[0]?.status).toBe("applied");
  });
});
