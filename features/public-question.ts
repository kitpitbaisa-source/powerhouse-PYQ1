// Shape a stored question for the public question-list APIs.
//
// Stored questions carry review bookkeeping (verification evidence, hashes,
// corrections, provenance) and Cosmos system fields that the app never shows.
// Across the Prelims bank that is ~40 MB of the ~53 MB response, which makes the
// full list slow to download/parse and too large for Vercel's edge cache.
// Keep only the verification parts the client reads: status, warnings, issues
// and the answer/explanation check status/reason (see src/features/question-review.ts).

const OMITTED_FIELDS = new Set(["_rid", "_self", "_etag", "_attachments", "_ts", "provenance"]);
const CLIENT_CHECKS = ["answer", "explanation"] as const;

function toPublicVerification(verification: any) {
  if (!verification || typeof verification !== "object") return undefined;
  const checks: Record<string, { status: string; reason?: string | null }> = {};
  for (const name of CLIENT_CHECKS) {
    const check = verification.checks?.[name];
    if (check?.status) checks[name] = { status: check.status, reason: check.reason ?? null };
  }
  return {
    ...(verification.status ? { status: verification.status } : {}),
    ...(Object.keys(checks).length ? { checks } : {}),
    ...(Array.isArray(verification.issues) && verification.issues.length
      ? {
          issues: verification.issues.map((issue: any) => ({
            code: issue.code,
            check: issue.check,
            reason: issue.reason,
            ...(issue.requiredAction ? { requiredAction: issue.requiredAction } : {}),
          })),
        }
      : {}),
    ...(Array.isArray(verification.warnings) && verification.warnings.length ? { warnings: verification.warnings } : {}),
  };
}

export function toPublicQuestion(question: any) {
  const result: any = {};
  for (const [key, value] of Object.entries(question)) {
    if (!OMITTED_FIELDS.has(key)) result[key] = value;
  }
  if ("verification" in question) {
    const verification = toPublicVerification(question.verification);
    if (verification) result.verification = verification;
    else delete result.verification;
  }
  return result;
}

// The full list is rebuilt only when the underlying cache array changes.
let lastSource: any[] | null = null;
let lastPublic: any[] = [];

export function toPublicQuestionList(questions: any[]) {
  if (questions !== lastSource) {
    lastSource = questions;
    lastPublic = questions.map(toPublicQuestion).sort((a: any, b: any) => a.id - b.id);
  }
  return lastPublic;
}
