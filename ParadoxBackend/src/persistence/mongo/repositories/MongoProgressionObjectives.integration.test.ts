import assert from "node:assert/strict";
import test from "node:test";
import { GetMongoDb, MongoPersistenceLifecycle } from "../client";
import { Collections } from "../collections";
import { MongoProgressionTrackRepository } from "./MongoProgressionTrackRepository";

// [2026-10-26] The mastery card XP-bar merge (mergeObjectives `xpBar`, an aggregation pipeline with upsert) on a real MongoDB.
// Opt-in like the other Mongo integration checks: it deletes its own account's rows, so it runs only against an isolated database:
//   ALLOW_DB_INTEGRATION_TESTS=true MONGODB_URI=mongodb://127.0.0.1:<port> MONGODB_DB=<scratch db>
//   node --import tsx --test src/persistence/mongo/repositories/MongoProgressionObjectives.integration.test.ts
const SKIP = process.env.ALLOW_DB_INTEGRATION_TESTS !== "true" && "set ALLOW_DB_INTEGRATION_TESTS=true with an isolated MONGODB_URI and MONGODB_DB";

test("a real MongoDB stores an XP bar by level, then value, and keeps the per-field guard for other objectives", { skip: SKIP }, async () => {
    assert.ok(process.env.MONGODB_URI, "MONGODB_URI is required for the isolated integration test");
    assert.ok(process.env.MONGODB_DB, "MONGODB_DB is required for the isolated integration test");
    const User = "xpbar-integration-user";
    const Collection = (await GetMongoDb()).collection(Collections.ProgressionObjectives);
    await Collection.deleteMany({ userId: User });
    const Repo = new MongoProgressionTrackRepository();
    const BAR = "MasteryObjective_Weapon_Axe_Mantis_PrestigeXP";
    const Bar = async () => {
        const Row = (await Repo.getObjectives(User, [BAR]))[0]!;
        return [Row.value, Row.completedCount];
    };

    await Repo.mergeObjectives(User, [{ objectiveId: BAR, value: 950, completedCount: 10, xpBar: true }]);   // upsert of a new row
    assert.deepEqual(await Bar(), [950, 10]);
    await Repo.mergeObjectives(User, [{ objectiveId: BAR, value: 50, completedCount: 11, xpBar: true }]);
    assert.deepEqual(await Bar(), [50, 11]);
    await Repo.mergeObjectives(User, [{ objectiveId: BAR, value: 990, completedCount: 10, xpBar: true }]);
    assert.deepEqual(await Bar(), [50, 11]);
    await Repo.mergeObjectives(User, [
        { objectiveId: BAR, value: 70, completedCount: 11, xpBar: true },
        { objectiveId: "Plain", value: 5, completedCount: 2 },
    ]);
    await Repo.mergeObjectives(User, [
        { objectiveId: BAR, value: 60, completedCount: 11, xpBar: true },
        { objectiveId: "Plain", value: 9, completedCount: 1 },
    ]);
    assert.deepEqual(await Bar(), [70, 11]);
    const Plain = (await Repo.getObjectives(User, ["Plain"]))[0]!;
    assert.deepEqual([Plain.value, Plain.completedCount], [9, 2]);
    const Doc = await Collection.findOne({ _id: `${User}::${BAR}` as any });
    assert.deepEqual([Doc?.userId, Doc?.objectiveId, typeof Doc?.updatedAt], [User, BAR, "string"]);

    await Collection.deleteMany({ userId: User });
    await new MongoPersistenceLifecycle().stop();
});
