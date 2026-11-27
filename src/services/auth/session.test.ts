import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import mongoose, { Types } from "mongoose";

const URI = process.env.MONGODB_URI ?? process.env.MONGO_URI;
const suite = URI ? describe : describe.skip;

if (!URI) {
  console.warn("MONGODB_URI not set; skipping auth session integration tests");
}

suite("auth session rotation", () => {
  let UserModel: typeof import("../../models/User.js").UserModel;
  let AuthSessionModel: typeof import("../../models/AuthSession.js").AuthSessionModel;
  let createSession: typeof import("./session.js").createSession;
  let rotateRefreshToken: typeof import("./session.js").rotateRefreshToken;
  let revokeSession: typeof import("./session.js").revokeSession;
  let revokeAllForUser: typeof import("./session.js").revokeAllForUser;

  beforeAll(async () => {
    await mongoose.connect(URI!);
    ({ UserModel } = await import("../../models/User.js"));
    ({ AuthSessionModel } = await import("../../models/AuthSession.js"));
    ({ createSession, rotateRefreshToken, revokeSession, revokeAllForUser } =
      await import("./session.js"));
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  async function makeUser(): Promise<Types.ObjectId> {
    const u = await UserModel.create({
      email: `s-${new Types.ObjectId().toString()}@x.test`,
      name: "S",
    });
    return u._id as Types.ObjectId;
  }

  it("rotates refresh token and rejects the old one after grace", async () => {
    const userId = await makeUser();
    const s = await createSession(userId, {});
    const first = await rotateRefreshToken(s.refreshToken);
    expect(first.kind).toBe("rotated");
    if (first.kind !== "rotated") return;
    expect(first.refreshToken).not.toBe(s.refreshToken);

    // Within grace: idempotent, does not touch refresh cookie.
    const second = await rotateRefreshToken(s.refreshToken);
    expect(second.kind === "grace" || second.kind === "rotated").toBe(true);

    // Force the previous hash outside grace to simulate reuse later.
    await AuthSessionModel.updateOne(
      { _id: s.sessionId },
      { $set: { previousValidUntil: new Date(Date.now() - 60_000) } },
    );

    const third = await rotateRefreshToken(s.refreshToken);
    expect(third.kind).toBe("reuse-detected");

    const fresh = await AuthSessionModel.findById(s.sessionId).lean();
    expect(fresh?.revokedAt).toBeDefined();
  });

  it("revokeSession blocks further refresh", async () => {
    const userId = await makeUser();
    const s = await createSession(userId, {});
    await revokeSession(s.sessionId, "test");
    const r = await rotateRefreshToken(s.refreshToken);
    expect(r.kind).toBe("not-found");
  });

  it("revokeAllForUser invalidates every device", async () => {
    const userId = await makeUser();
    const a = await createSession(userId, { deviceLabel: "A" });
    const b = await createSession(userId, { deviceLabel: "B" });
    await revokeAllForUser(userId, "test");

    const ra = await rotateRefreshToken(a.refreshToken);
    const rb = await rotateRefreshToken(b.refreshToken);
    expect(ra.kind).toBe("not-found");
    expect(rb.kind).toBe("not-found");
  });

  it("per-device logout only revokes that device", async () => {
    const userId = await makeUser();
    const a = await createSession(userId, { deviceLabel: "A" });
    const b = await createSession(userId, { deviceLabel: "B" });

    await revokeSession(a.sessionId, "user_logout");

    const ra = await rotateRefreshToken(a.refreshToken);
    const rb = await rotateRefreshToken(b.refreshToken);
    expect(ra.kind).toBe("not-found");
    expect(rb.kind === "rotated" || rb.kind === "grace").toBe(true);
  });
});
