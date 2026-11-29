import assert from "node:assert/strict";
import test from "node:test";
import { hashContent } from "./content-hash.js";
import { sourceQuestionSchema } from "./schema.js";
import { findSimilarMainsQuestions, toMainsProfile, type MainsSimilarityData, type MainsSimilarityStore } from "./mains-search.js";
import { createSimilarityLoader } from "../../src/features/similarity/client.js";

const dimensions = 3;
const space = { model: "gemini-embedding-2", dimensions, embeddingSpaceVersion: "gemini-embedding-2:3:sentence-similarity:normalized:v1" };

function question(id: string, text: string, extra: Record<string, unknown> = {}) {
  return { id, question: text, year: "2024", exam: "CSE Mains", paper: "GS3", subject: "Economy", topic: "Growth", ...extra };
}

function profileRow(q: Record<string, any>, vector: number[], extra: Record<string, unknown> = {}) {
  return {
    id: `mains-questions:${q.id}`, sourceContainer: "mains-questions", questionId: q.id,
    status: "ready", holds: [], verificationStatus: "unverified",
    verificationHash: hashContent(sourceQuestionSchema.parse(q)),
    primary: [{ concept_id: `concept_${q.id}`, canonical_name: `Concept ${q.id}` }],
    secondary: [{ concept_id: "inclusive_growth", canonical_name: "Inclusive growth" }],
    highlights: [{ concept_id: `concept_${q.id}`, field: "question", exact_text: q.question.split(" ")[0] }],
    embedding: { ...space, vector },
    ...extra,
  };
}

function storeOf(entries: { q: Record<string, any>; row: Record<string, any> }[]): MainsSimilarityStore {
  const data: MainsSimilarityData = {
    profiles: new Map(entries.flatMap(({ row }) => { const p = toMainsProfile(row); return p ? [[p.id, p] as const] : []; })),
    questions: new Map(entries.map(({ q }) => [String(q.id), q])),
    syllabus: [],
  };
  return { load: async () => data };
}

const source = question("100", "Inclusive growth and HDI in India");
const close = question("101", "Human development lagging growth");
const near = question("102", "Inequality and growth");
const far = question("103", "Ethics in administration");

test("ranks Mains profiles by cosine and keeps only matches near the best one", async () => {
  const store = storeOf([
    { q: source, row: profileRow(source, [1, 0, 0]) },
    { q: close, row: profileRow(close, [0.99, 0.14, 0]) },
    { q: near, row: profileRow(near, [0.97, 0.24, 0]) },
    { q: far, row: profileRow(far, [0.6, 0.8, 0]) },
  ]);
  const result = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "100" }, store);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.matches.map(match => match.questionId), ["101", "102"]);
  assert.ok(result.matches[0].score >= result.matches[1].score);
  assert.equal(result.matches[0].relation, "partial_concept_overlap");
  assert.deepEqual(result.matches[0].sharedConcepts, [{ conceptId: "inclusive_growth", canonicalName: "Inclusive growth" }]);
  assert.equal(result.matches[0].question.kind, "descriptive");

  // The app's own response parser accepts the result.
  const load = createSimilarityLoader(async () => new Response(JSON.stringify(result)));
  const parsed = await load({ sourceContainer: "mains-questions", questionId: "100" });
  assert.equal(parsed.status, "ready");
  assert.equal(parsed.matches.length, 2);

  // The purge path asks for a wider neighbour list without the top-score window.
  const wide = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "100" }, store, { limit: 30 });
  assert.deepEqual(wide.matches.map(match => match.questionId), ["101", "102", "103"]);
});

test("held or pending-review profiles do not match and are not matched", async () => {
  const store = storeOf([
    { q: source, row: profileRow(source, [1, 0, 0], { holds: ["SOURCE_REVIEW_REQUIRED"] }) },
    { q: close, row: profileRow(close, [1, 0, 0], { verificationStatus: "pending_review", status: "pending_review" }) },
    { q: near, row: profileRow(near, [0.97, 0.24, 0]) },
  ]);
  const held = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "100" }, store);
  assert.equal(held.status, "pending");
  const other = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "102" }, store);
  assert.equal(other.status, "ready");
  assert.deepEqual(other.matches, []);
});

test("a question edited after its profile was built is stale and excluded", async () => {
  const edited = { ...close, question: "Edited wording" };
  const store = storeOf([
    { q: source, row: profileRow(source, [1, 0, 0]) },
    { q: edited, row: profileRow(close, [0.99, 0.14, 0]) },
    { q: near, row: profileRow(near, [0.97, 0.24, 0]) },
  ]);
  const stale = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "101" }, store);
  assert.equal(stale.status, "stale");
  const result = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "100" }, store);
  assert.deepEqual(result.matches.map(match => match.questionId), ["102"]);
});

test("missing profiles report pending", async () => {
  const result = await findSimilarMainsQuestions({ sourceContainer: "mains-questions", questionId: "999" }, storeOf([]));
  assert.equal(result.status, "pending");
  assert.equal(result.matches.length, 0);
});
