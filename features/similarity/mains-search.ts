import type { Database } from "@azure/cosmos";
import { z } from "zod";
import { hashContent } from "./content-hash.js";
import { highlightEvidenceSchema, sourceQuestionSchema } from "./schema.js";
import { applyMainsSyllabus, mainsSyllabusContainerId } from "../taxonomy/mains.js";
import type {
  HighlightEvidence, QuestionReference, SharedConcept, SimilarityMatch, SimilarityQuestionContent, SimilarityResponse,
} from "./types.js";

// Mains similarity reads the reviewed Mains profiles in `mains_question_profiles`
// (built by the Mains concept pipeline) and ranks them the same way as Prelims:
// 0.9 * embedding cosine + a shared-concept bonus. That container has no vector
// index, so the ready vectors are loaded once per server instance and ranked in
// memory (~935 profiles); finished results are cached in `similarity_results`.

export const mainsProfileContainerId = "mains_question_profiles";
export const mainsSourceContainer = "mains-questions" as const;
export const mainsRankingVersion = "mains-enriched-cosine-overlap-v1";
const cosineWeight = 0.9;
const sharedConceptBonus = (sharedCount: number) => sharedCount >= 1 ? 0.1 : 0.075;
// Top matches only: at most 5, each within 3 points of the question's best match.
// Mains questions rarely share concept IDs, so scores cluster (median ~82%); a
// relative window keeps the clearly closest questions without leaving any empty.
const maxResults = 5;
const topScoreWindow = 3;
const dataTtlMs = 10 * 60 * 1000;

const conceptSchema = z.object({ concept_id: z.string().min(1), canonical_name: z.string().min(1) });
const embeddingSchema = z.object({
  model: z.string(), dimensions: z.number().int().positive(), embeddingSpaceVersion: z.string(),
  vector: z.array(z.number()),
});
const profileRowSchema = z.object({
  id: z.string(),
  sourceContainer: z.string(),
  questionId: z.string(),
  status: z.string().nullable().optional(),
  holds: z.array(z.unknown()).nullable().optional(),
  verificationStatus: z.string().nullable().optional(),
  verificationHash: z.string().nullable().optional(),
  primary: z.array(conceptSchema).nullable().optional(),
  secondary: z.array(conceptSchema).nullable().optional(),
  highlights: z.array(z.unknown()).nullable().optional(),
  embedding: embeddingSchema.nullable().optional(),
});

export interface MainsProfile {
  id: string;
  questionId: string;
  status: string | null;
  held: boolean;
  verificationStatus: string | null;
  verificationHash: string | null;
  primary: SharedConcept[];
  secondary: SharedConcept[];
  highlights: HighlightEvidence[];
  embeddingSpace: string | null;
  vector: Float64Array | null;
}

export interface MainsSimilarityData {
  profiles: Map<string, MainsProfile>;
  // Raw source documents from the `mains-questions` container, by question ID.
  questions: Map<string, Record<string, any>>;
  syllabus: readonly unknown[];
}

export interface MainsSimilarityStore {
  load(): Promise<MainsSimilarityData>;
}

function normalize(vector: number[]): Float64Array | null {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm === 0 || vector.some(value => !Number.isFinite(value))) return null;
  return Float64Array.from(vector, value => value / norm);
}

export function toMainsProfile(row: unknown): MainsProfile | undefined {
  const parsed = profileRowSchema.safeParse(row);
  if (!parsed.success || parsed.data.sourceContainer !== mainsSourceContainer ||
      parsed.data.id !== `${mainsSourceContainer}:${parsed.data.questionId}`) return undefined;
  const value = parsed.data;
  const embedding = value.embedding && value.embedding.vector.length === value.embedding.dimensions ? value.embedding : null;
  const concept = (item: z.infer<typeof conceptSchema>) => ({ conceptId: item.concept_id, canonicalName: item.canonical_name });
  return {
    id: value.id,
    questionId: value.questionId,
    status: value.status ?? null,
    held: (value.holds?.length ?? 0) > 0,
    verificationStatus: value.verificationStatus ?? null,
    verificationHash: value.verificationHash ?? null,
    primary: (value.primary ?? []).map(concept),
    secondary: (value.secondary ?? []).map(concept),
    highlights: (value.highlights ?? []).flatMap(item => {
      const highlight = highlightEvidenceSchema.safeParse(item);
      return highlight.success ? [highlight.data as HighlightEvidence] : [];
    }),
    embeddingSpace: embedding ? `${embedding.model}:${embedding.dimensions}:${embedding.embeddingSpaceVersion}` : null,
    vector: embedding ? normalize(embedding.vector) : null,
  };
}

const pendingReviewMessage = "Question verification or concept review is required before similarity matching.";

function isUsable(profile: MainsProfile): boolean {
  return profile.status === "ready" && !profile.held && profile.verificationStatus !== "pending_review" &&
    !!profile.vector && !!profile.embeddingSpace && profile.primary.length > 0;
}

// The profile is bound to the question text it was reviewed against: the same
// normalized-source hash the Prelims pipeline uses (sourceQuestionSchema + sha256).
function sourceMatches(profile: MainsProfile, question: Record<string, any> | undefined): boolean {
  if (!question || question.isActive === false) return false;
  const parsed = sourceQuestionSchema.safeParse(question);
  return parsed.success && parsed.data.isActive && !parsed.data.question.startsWith("Q_") &&
    hashContent(parsed.data) === profile.verificationHash;
}

function questionContent(question: Record<string, any>, syllabus: readonly unknown[]): SimilarityQuestionContent | undefined {
  const [display] = applyMainsSyllabus([question], syllabus);
  const id = String(question.id);
  if (!display || question.exam == null || question.year == null || typeof question.question !== "string") return undefined;
  return {
    sourceContainer: mainsSourceContainer, questionId: id, id,
    question: question.question, exam: String(question.exam), year: String(question.year),
    subject: display.subject, topic: display.topic ?? null, subtopics: [],
    subjectClassification: display.subjectClassification,
    kind: "descriptive",
    paper: question.paper == null ? null : String(question.paper),
    modelAnswer: question.modelAnswer ?? question.model_answer ?? question.answer ?? null,
  };
}

function explainMatch(source: MainsProfile, candidate: MainsProfile) {
  const primary = new Set(source.primary.map(concept => concept.conceptId));
  const all = new Set([...primary, ...source.secondary.map(concept => concept.conceptId)]);
  const targetAll = [...candidate.primary, ...candidate.secondary];
  const seen = new Set<string>();
  const shared = targetAll.filter(concept => all.has(concept.conceptId) && !seen.has(concept.conceptId) && seen.add(concept.conceptId));
  const samePrimary = primary.size === candidate.primary.length && candidate.primary.every(concept => primary.has(concept.conceptId));
  return {
    relation: samePrimary ? "same_concept" as const : shared.length ? "partial_concept_overlap" as const : "related_concept" as const,
    reasons: shared.length
      ? [`Shared concepts: ${shared.map(concept => concept.canonicalName).join("; ")}`]
      : ["Similar concept descriptions based on the stored embeddings."],
    sharedConcepts: shared,
  };
}

function allConcepts(profile: MainsProfile): SharedConcept[] {
  const seen = new Set<string>();
  return [...profile.primary, ...profile.secondary].filter(concept => !seen.has(concept.conceptId) && seen.add(concept.conceptId));
}

function dot(left: Float64Array, right: Float64Array): number {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += left[index] * right[index];
  return Math.max(-1, Math.min(1, sum));
}

export async function findSimilarMainsQuestions(
  reference: QuestionReference,
  store: MainsSimilarityStore,
  // `limit` without the top-score window is used by the cache purge to find neighbours.
  options: { limit?: number; topOnly?: boolean } = {},
): Promise<SimilarityResponse> {
  const limit = Math.max(1, Math.min(options.limit ?? maxResults, 50));
  const topOnly = options.topOnly ?? options.limit === undefined;
  const { profiles, questions, syllabus } = await store.load();
  const profile = profiles.get(`${mainsSourceContainer}:${reference.questionId}`);
  if (!profile || !isUsable(profile)) {
    const pendingReview = profile?.held || profile?.status === "pending_review" || profile?.verificationStatus === "pending_review";
    return {
      status: pendingReview ? "pending" : profile?.status === "failed" ? "failed" : profile?.status === "ready" ? "stale" : "pending",
      source: reference, matches: [],
      message: pendingReview ? pendingReviewMessage : "No ready concept profile is available for this question.",
    };
  }
  const sourceQuestion = questions.get(reference.questionId);
  if (!sourceMatches(profile, sourceQuestion)) {
    return { status: "stale", source: reference, matches: [], message: "The concept profile needs updating." };
  }
  if (sourceQuestion!.verification?.status === "pending_review") {
    return { status: "pending", source: reference, matches: [], message: sourceQuestion!.verification.reason || pendingReviewMessage };
  }

  const ranked: { candidate: MainsProfile; score: number; explanation: ReturnType<typeof explainMatch> }[] = [];
  for (const candidate of profiles.values()) {
    if (candidate.id === profile.id || !isUsable(candidate) || candidate.embeddingSpace !== profile.embeddingSpace ||
        candidate.vector!.length !== profile.vector!.length) continue;
    const cosine = dot(profile.vector!, candidate.vector!);
    if (cosine <= 0) continue;
    const explanation = explainMatch(profile, candidate);
    ranked.push({ candidate, score: cosineWeight * cosine + sharedConceptBonus(explanation.sharedConcepts.length), explanation });
  }
  ranked.sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id));

  const matches: SimilarityMatch[] = [];
  for (const { candidate, score, explanation } of ranked) {
    const question = questions.get(candidate.questionId);
    if (!sourceMatches(candidate, question) || question!.verification?.status === "pending_review") continue;
    const content = questionContent(question!, syllabus);
    if (!content) continue;
    if (topOnly && matches.length && Math.round(score * 100) < matches[0].score - topScoreWindow) break;
    matches.push({
      sourceContainer: mainsSourceContainer, questionId: candidate.questionId,
      profileId: `${mainsSourceContainer}:${candidate.questionId}`,
      score: Math.round(score * 100),
      ...explanation,
      allConcepts: allConcepts(candidate),
      highlights: candidate.highlights,
      question: content,
    });
    if (matches.length === limit) break;
  }
  return {
    status: "ready", source: reference, rankingVersion: mainsRankingVersion, matches,
    sourceHighlights: profile.highlights,
    sourceConcepts: allConcepts(profile),
    sourceSubtopics: [],
  };
}

export class CosmosMainsSimilarityStore implements MainsSimilarityStore {
  private cached: { data: MainsSimilarityData; loadedAt: number } | null = null;
  private loading: Promise<MainsSimilarityData> | null = null;
  constructor(private readonly database: Database) {}

  async load(): Promise<MainsSimilarityData> {
    if (this.cached && Date.now() - this.cached.loadedAt < dataTtlMs) return this.cached.data;
    if (!this.loading) {
      this.loading = this.read()
        .then(data => { this.cached = { data, loadedAt: Date.now() }; return data; })
        .finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  private async read(): Promise<MainsSimilarityData> {
    // Only the fields ranking needs: skips the unused `original` vectors and review payloads.
    const [profileRows, questionRows, syllabus] = await Promise.all([
      this.database.container(mainsProfileContainerId).items.query<unknown>(`SELECT c.id, c.sourceContainer, c.questionId,
        c.processing.status AS status, c.processing.holds AS holds,
        c.verification.status AS verificationStatus, c.verification.sourceContentHash AS verificationHash,
        c.request.extraction.concept_profile.primary_concepts AS primary,
        c.request.extraction.concept_profile.secondary_concepts AS secondary,
        c.request.extraction.highlight_evidence AS highlights,
        c.embeddings.enriched AS embedding FROM c`).fetchAll(),
      this.database.container(mainsSourceContainer).items.readAll<Record<string, any>>().fetchAll(),
      this.database.container(mainsSyllabusContainerId).items.query<unknown>("SELECT * FROM c WHERE c.isActive = true").fetchAll(),
    ]);
    const profiles = new Map<string, MainsProfile>();
    for (const row of profileRows.resources) {
      const profile = toMainsProfile(row);
      if (profile) profiles.set(profile.id, profile);
    }
    const questions = new Map<string, Record<string, any>>();
    for (const question of questionRows.resources) {
      if (question?.id != null && question.id !== "__cache_version__") questions.set(String(question.id), question);
    }
    return { profiles, questions, syllabus: syllabus.resources };
  }
}
