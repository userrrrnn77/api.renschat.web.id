import { afterEach, describe, expect, test } from "bun:test";
import { Types } from "mongoose";
import { UserModel } from "../../src/models/User.js";
import { CreditLedgerModel } from "../../src/models/CreditLedger.js";
import { GenerationJobModel } from "../../src/models/GenerationJob.js";
import { consumeCredit, refundJobCredits } from "../../src/services/credits.service.js";

type Row = { _id: string; operationId: string; status: string };
const restore: Array<() => void> = [];
afterEach(() => {
  while (restore.length) restore.pop()!();
});

function stub(model: object, key: string, fn: Function) {
  const original = Object.getOwnPropertyDescriptor(model, key);
  Object.defineProperty(model, key, { configurable: true, writable: true, value: fn });
  restore.push(() => {
    if (original) Object.defineProperty(model, key, original);
    else Reflect.deleteProperty(model, key);
  });
}

function fixture(initialBalance: number) {
  let balance = initialBalance;
  const ledger = new Map<string, Row>();
  const markers = new Set<string>();
  const lean = <T>(value: T) => ({ lean: async () => value });
  const copy = (row?: Row) => row ? { ...row } : null;

  stub(CreditLedgerModel, "findOne", ({ operationId }: { operationId: string }) =>
    lean(copy(ledger.get(operationId))));
  stub(CreditLedgerModel, "findById", (id: string) => lean(copy(ledger.get(id))));
  stub(CreditLedgerModel, "create", async (op: Omit<Row, "_id">) => {
    if (ledger.has(op.operationId)) throw Object.assign(new Error("duplicate"), { code: 11000 });
    ledger.set(op.operationId, { ...op, _id: op.operationId });
  });
  type Filter = { _id: string; status?: string | { $ne: string } };
  function update(filter: Filter, patch: { $set: { status: string } }) {
    const row = ledger.get(filter._id);
    if (!row) return null;
    if (typeof filter.status === "string" && row.status !== filter.status) return null;
    if (typeof filter.status === "object" && row.status === filter.status.$ne) return null;
    Object.assign(row, patch.$set);
    return copy(row);
  }
  stub(CreditLedgerModel, "findOneAndUpdate", (f: Filter, p: Parameters<typeof update>[1]) => lean(update(f, p)));
  stub(CreditLedgerModel, "updateOne", async (f: Filter, p: Parameters<typeof update>[1]) =>
    ({ modifiedCount: update(f, p) ? 1 : 0 }));

  stub(UserModel, "exists", async ({ recentCreditOps }: { recentCreditOps: string }) =>
    markers.has(recentCreditOps) ? { _id: "user" } : null);
  stub(UserModel, "findOneAndUpdate", (
    filter: { recentCreditOps: { $ne: string }; "credits.imageFlux3"?: { $gte: number } },
    patch: { $inc: { "credits.imageFlux3": number }; $push: { recentCreditOps: { $each: string[] } } },
  ) => {
    if (markers.has(filter.recentCreditOps.$ne) || balance < (filter["credits.imageFlux3"]?.$gte ?? 0)) {
      return lean(null);
    }
    balance += patch.$inc["credits.imageFlux3"];
    for (const id of patch.$push.recentCreditOps.$each) markers.add(id);
    return lean({ credits: { imageFlux3: balance } });
  });
  stub(GenerationJobModel, "updateOne", async () => ({ modifiedCount: 1 }));
  return { ledger, balance: () => balance };
}

describe("credits.service", () => {
  test("20 distinct jobs competing for one credit yield one debit", async () => {
    const f = fixture(1);
    const user = new Types.ObjectId();
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      consumeCredit(user, "imageFlux3", new Types.ObjectId().toString())));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(f.balance()).toBe(0);
    expect([...f.ledger.values()].filter(row => row.status === "applied")).toHaveLength(1);
  });

  test("replaying a successful consume returns success without a second debit", async () => {
    const f = fixture(2);
    const user = new Types.ObjectId();
    const job = new Types.ObjectId().toString();
    expect(await consumeCredit(user, "imageFlux3", job)).toBe(true);
    expect(await consumeCredit(user, "imageFlux3", job)).toBe(true);
    expect(f.balance()).toBe(1);
    expect(f.ledger.size).toBe(1);
  });

  test("two refunds for one job produce one credit and one ledger row", async () => {
    const f = fixture(0);
    const job = { _id: new Types.ObjectId(), userId: new Types.ObjectId(), creditCost: { imageFlux3: 1, videoCosmos: 0 } };
    await Promise.all([refundJobCredits(job), refundJobCredits(job)]);
    expect(f.balance()).toBe(1);
    expect(f.ledger.size).toBe(1);
    expect([...f.ledger.values()][0]?.status).toBe("applied");
  });
});
