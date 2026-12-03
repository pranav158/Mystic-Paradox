import assert from "node:assert/strict";
import test from "node:test";
import { LaterXpBarState } from "../../../controllers/masteryReport";
import { XpBarMergePipeline } from "./MongoProgressionTrackRepository";

// [2026-10-26] The Mongo XP-bar update is an aggregation pipeline. This evaluates it with the few operators it uses, against
// the plan's rule (LaterXpBarState) over every order of stored and reported states. MongoProgressionObjectives.integration.test.ts
// runs the same writes on a real server.

type Doc = Record<string, any>;

function Evaluate(expression: any, doc: Doc): any {
    if (typeof expression === "string") return expression.startsWith("$") ? doc[expression.slice(1)] : expression;
    if (typeof expression !== "object" || expression === null) return expression;
    const [Operator, Args] = Object.entries(expression)[0] as [string, any];
    switch (Operator) {
        case "$literal": return Args;
        case "$ifNull": { const Value = Evaluate(Args[0], doc); return Value === undefined || Value === null ? Evaluate(Args[1], doc) : Value; }
        case "$gt": return Evaluate(Args[0], doc) > Evaluate(Args[1], doc);
        case "$eq": return Evaluate(Args[0], doc) === Evaluate(Args[1], doc);
        case "$or": return Args.some((Arg: any) => Evaluate(Arg, doc) === true);
        case "$and": return Args.every((Arg: any) => Evaluate(Arg, doc) === true);
        case "$cond": return Evaluate(Args[0], doc) === true ? Evaluate(Args[1], doc) : Evaluate(Args[2], doc);
        default: throw new Error(`operator ${Operator} not modelled`);
    }
}

function Apply(pipeline: any[], doc: Doc | undefined): Doc {
    let Current: Doc = doc ?? {};
    for (const Stage of pipeline) {
        assert.deepEqual(Object.keys(Stage), ["$set"]);
        const Next = { ...Current };
        for (const [Field, Expression] of Object.entries(Stage.$set)) Next[Field] = Evaluate(Expression, Current);   // one stage reads the input doc
        Current = Next;
    }
    return Current;
}

test("the Mongo XP-bar update takes a row only when it is later than the stored pair, exactly like the plan", () => {
    const States = [[0, 0], [50, 10], [950, 10], [50, 11], [70, 11], [0, 12]].map(([value, completedCount]) => ({ value, completedCount }));
    for (const Stored of [undefined, ...States]) {
        for (const Row of States) {
            const Doc = Stored === undefined ? undefined : { _id: "u1::Bar", ...Stored, userId: "u1", objectiveId: "Bar", updatedAt: "then" };
            const After = Apply(XpBarMergePipeline("u1", { objectiveId: "Bar", ...Row }, "now"), Doc);
            const Expected = LaterXpBarState(Stored, Row);
            assert.deepEqual({ value: After.value, completedCount: After.completedCount }, Expected, `${JSON.stringify(Stored)} + ${JSON.stringify(Row)}`);
            assert.deepEqual([After.userId, After.objectiveId, After.updatedAt], ["u1", "Bar", "now"]);
        }
    }
});

test("the XP-bar update writes its strings as literals, never as field paths", () => {
    const Stage = (XpBarMergePipeline("$user", { objectiveId: "$objective", value: 1, completedCount: 1 }, "$now")[0] as any).$set;
    assert.deepEqual([Stage.userId, Stage.objectiveId, Stage.updatedAt], [{ $literal: "$user" }, { $literal: "$objective" }, { $literal: "$now" }]);
});
