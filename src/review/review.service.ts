import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { ReviewPrismaService } from './review-prisma.service';
import { AutopilotDbLoggerService } from '../autopilot/services/autopilot-db-logger.service';
import {
  buildChallengeResultRecords,
  isValidChallengeResultStatus,
  type ChallengeResultCandidate,
  type ChallengeResultPlacementWinner,
  type ChallengeResultRecord,
} from './challenge-result.utils';

interface SubmissionRecord {
  id: string;
}

interface AiFailedDecisionRecord {
  submissionId: string;
}

export interface ActiveContestSubmission {
  id: string;
  memberId: string | null;
  isLatest: boolean;
  submissionRank: number;
}

interface ReviewRecord {
  submissionId: string | null;
  resourceId: string;
}

interface PendingCountRecord {
  count: number | string;
}

interface MarathonMatchReviewReadinessRecord {
  expectedSubmissionCount: number | string;
  reviewedSubmissionCount: number | string;
  completedSubmissionCount: number | string;
  finalScoreSubmissionCount: number | string;
}

interface ReviewDetailRecord {
  id: string;
  phaseId: string | null;
  resourceId: string;
  submissionId: string | null;
  scorecardId: string | null;
  score: number | string | null;
  status: string | null;
}

export interface PassingReviewDetailRecord {
  id: string;
  phaseId: string | null;
  resourceId: string;
  submissionId: string;
  scorecardId: string | null;
  score: number | string | null;
  status: string | null;
  submitterMemberId: string | null;
  passingScore: number | string | null;
}

interface ScorecardRecord {
  minimumPassingScore: number | string | null;
}

interface AppealCountRecord {
  count: number | string;
}

interface ReviewAggregationRow {
  submissionId: string;
  legacySubmissionId: string | null;
  memberId: string | null;
  submittedDate: Date | null;
  finalScore: number | string | null;
  scorecardId: string | null;
  scorecardLegacyId: string | null;
  minimumPassingScore: number | string | null;
  reviewTypeName: string | null;
  scorecardType: string | null;
}

interface ChallengeResultAggregationRow {
  submissionId: string;
  memberId: string | null;
  submissionRank: number | string | null;
  submittedDate: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  status: string | null;
  isLatest: boolean;
  initialScore: number | string | null;
  finalScore: number | string | null;
  scorecardId: string | null;
  minimumPassingScore: number | string | null;
  reviewTypeName: string | null;
  scorecardType: string | null;
  aiDecisionScore?: number | string | null;
  aiDecisionStatus?: string | null;
  aiDecisionMinPassingThreshold?: number | string | null;
}

interface ReviewSummationSummaryRecord {
  submissionId: string;
  legacySubmissionId: string | null;
  memberId: string | null;
  submittedDate: Date | null;
  aggregateScore: number | string | null;
  scorecardId: string | null;
  scorecardLegacyId: string | null;
  isPassing: boolean | null;
  minimumPassingScore: number | string | null;
}

export interface SubmissionSummary {
  submissionId: string;
  legacySubmissionId: string | null;
  memberId: string | null;
  submittedDate: Date | null;
  aggregateScore: number;
  scorecardId: string | null;
  scorecardLegacyId: string | null;
  passingScore: number;
  isPassing: boolean;
}

/**
 * Controls how final review summaries are loaded for challenge finalization.
 */
export interface GenerateReviewSummaryOptions {
  /**
   * When true, finalized review summations are preserved when present, even if
   * none meet the scorecard passing score. This is used by challenge types such
   * as Marathon Match where ranking is driven by final summation scores and
   * there is no minimum passing score.
   */
  preserveFinalSummations?: boolean;
}

export interface MarathonMatchReviewReadiness {
  expectedSubmissionCount: number;
  reviewedSubmissionCount: number;
  completedSubmissionCount: number;
  finalScoreSubmissionCount: number;
}

@Injectable()
export class ReviewService {
  private static readonly REVIEW_TABLE = Prisma.sql`"review"`;
  private static readonly SUBMISSION_TABLE = Prisma.sql`"submission"`;
  private static readonly AI_REVIEW_CONFIG_TABLE = Prisma.sql`"aiReviewConfig"`;
  private static readonly AI_REVIEW_DECISION_TABLE = Prisma.sql`"aiReviewDecision"`;
  private static readonly AI_REVIEW_DECISION_ESCALATION_TABLE = Prisma.sql`"aiReviewDecisionEscalation"`;
  private static readonly REVIEW_SUMMATION_TABLE = Prisma.sql`"reviewSummation"`;
  private static readonly SCORECARD_TABLE = Prisma.sql`"scorecard"`;
  private static readonly REVIEW_TYPE_TABLE = Prisma.sql`"reviewType"`;
  private static readonly APPEAL_TABLE = Prisma.sql`"appeal"`;
  private static readonly APPEAL_RESPONSE_TABLE = Prisma.sql`"appealResponse"`;
  private static readonly REVIEW_ITEM_COMMENT_TABLE = Prisma.sql`"reviewItemComment"`;
  private static readonly REVIEW_ITEM_TABLE = Prisma.sql`"reviewItem"`;
  private static readonly AI_WORKFLOW_RUN_TABLE = Prisma.sql`"aiWorkflowRun"`;
  private static readonly CHALLENGE_RESULT_TABLE = Prisma.sql`"challengeResult"`;
  private static readonly FINAL_REVIEW_TYPE_NAMES = new Set<string>([
    'REVIEW',
    'REGULAR REVIEW',
    'ITERATIVE REVIEW',
    'PEER REVIEW',
    'POST-MORTEM REVIEW',
    'COMMITTEE REVIEW',
    'FINAL REVIEW',
  ]);
  private static readonly EXCLUDED_REVIEW_TYPE_NAMES = new Set<string>([
    'SCREENING',
    'CHECKPOINT SCREENING',
  ]);
  private static readonly REVIEW_SCORECARD_TYPES = new Set<string>([
    'REVIEW',
    'REGULAR_REVIEW',
    'ITERATIVE_REVIEW',
  ]);

  constructor(
    private readonly prisma: ReviewPrismaService,
    private readonly dbLogger: AutopilotDbLoggerService,
  ) {}

  private resolvePassingScore(
    value: number | string | null | undefined,
  ): number {
    if (value === null || value === undefined) {
      return 50;
    }

    const numericValue = typeof value === 'number' ? value : Number(value);

    return Number.isFinite(numericValue) ? numericValue : 50;
  }

  private static normalizeTypeName(
    value: string | null | undefined,
  ): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    return trimmed.toUpperCase();
  }

  private static isFinalReviewType(value: string | null | undefined): boolean {
    const normalized = ReviewService.normalizeTypeName(value);
    if (!normalized) {
      return false;
    }

    if (ReviewService.EXCLUDED_REVIEW_TYPE_NAMES.has(normalized)) {
      return false;
    }

    return ReviewService.FINAL_REVIEW_TYPE_NAMES.has(normalized);
  }

  private static isScreeningReviewType(
    value: string | null | undefined,
  ): boolean {
    const normalized = ReviewService.normalizeTypeName(value);
    if (!normalized) {
      return false;
    }

    return ReviewService.EXCLUDED_REVIEW_TYPE_NAMES.has(normalized);
  }

  /**
   * Resolve whether a finalized AI review decision counts as passing review.
   * @param status Upper-cased AI decision status.
   * @param score Decision total score.
   * @param minPassingThreshold AI review config passing threshold, when set.
   * @returns `true` for PASSED decisions, and for HUMAN_OVERRIDE decisions whose
   * score meets the threshold (or that have no usable threshold).
   * @throws Never.
   */
  private static isAiDecisionPassing(
    status: string | null | undefined,
    score: number,
    minPassingThreshold: number | null,
  ): boolean {
    const normalizedStatus = status?.trim().toUpperCase();
    if (normalizedStatus === 'PASSED') {
      return true;
    }

    if (normalizedStatus === 'HUMAN_OVERRIDE') {
      return minPassingThreshold === null || score >= minPassingThreshold;
    }

    return false;
  }

  /**
   * Convert a raw numeric DB value into a finite number.
   * @param value Raw numeric/decimal value from a raw query.
   * @returns Finite number, or `null` when absent or not numeric.
   * @throws Never.
   */
  private static toFiniteNumberOrNull(value: unknown): number | null {
    if (value === null || value === undefined || value === '') {
      return null;
    }

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private static isReviewScorecardType(
    value: string | null | undefined,
  ): boolean {
    const normalized = ReviewService.normalizeTypeName(value);
    if (!normalized) {
      return false;
    }

    return ReviewService.REVIEW_SCORECARD_TYPES.has(normalized);
  }

  private buildPendingReviewLockId(
    phaseId: string,
    resourceId: string,
    submissionId: string | null,
  ): bigint {
    const key = [
      phaseId?.trim() ?? '',
      resourceId?.trim() ?? '',
      submissionId?.trim() ?? 'null',
    ].join('|');

    const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);

    return BigInt.asIntN(64, BigInt(`0x${hash || '0'}`));
  }

  async getTopFinalReviewScores(
    challengeId: string,
    limit = 3,
  ): Promise<
    Array<{
      memberId: string;
      submissionId: string;
      aggregateScore: number;
    }>
  > {
    if (!challengeId) {
      return [];
    }

    const fetchLimit = Math.max(limit, 1) * 5;
    const limitClause = Prisma.sql`LIMIT ${fetchLimit}`;

    try {
      const rows = await this.prisma.$queryRaw<
        Array<{
          memberId: string | null;
          submissionId: string;
          aggregateScore: number | string | null;
        }>
      >(Prisma.sql`
        SELECT
          s."memberId" AS "memberId",
          s."id" AS "submissionId",
          rs."aggregateScore" AS "aggregateScore"
        FROM ${ReviewService.REVIEW_SUMMATION_TABLE} rs
        INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
          ON s."id" = rs."submissionId"
        WHERE s."challengeId" = ${challengeId}
          AND rs."isFinal" = true
          AND rs."aggregateScore" IS NOT NULL
          AND s."memberId" IS NOT NULL
          AND (
            s."type" IS NULL
            OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
          )
        ORDER BY rs."aggregateScore" DESC, s."submittedDate" ASC, s."id" ASC
        ${limitClause}
      `);

      const winnersFromSummations = this.selectUniqueMemberScoresFromSummations(
        rows,
        limit,
      );

      let winners = winnersFromSummations;
      let dataSource: 'reviewSummation' | 'reviewSummaries' = 'reviewSummation';

      if (!winners.length) {
        winners = await this.deriveTopScoresFromSummaries(challengeId, limit);
        if (winners.length) {
          dataSource = 'reviewSummaries';
        }
      }

      void this.dbLogger.logAction('review.getTopFinalReviewScores', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          limit,
          rowsExamined: rows.length,
          winnersCount: winners.length,
          dataSource,
        },
      });

      return winners;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getTopFinalReviewScores', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: { limit, error: err.message },
      });
      throw err;
    }
  }

  async getTopCheckpointReviewScores(
    challengeId: string,
    phaseId: string,
    limit = 3,
  ): Promise<
    Array<{
      memberId: string;
      submissionId: string;
      score: number;
    }>
  > {
    if (!challengeId || !phaseId) {
      return [];
    }

    const fetchLimit = Math.max(limit, 1) * 5;
    const limitClause = Prisma.sql`LIMIT ${fetchLimit}`;

    try {
      const rows = await this.prisma.$queryRaw<
        Array<{
          memberId: string | null;
          submissionId: string | null;
          score: number | string | null;
        }>
      >(Prisma.sql`
        SELECT
          s."memberId" AS "memberId",
          s."id" AS "submissionId",
          COALESCE(r."finalScore", r."initialScore") AS "score"
        FROM ${ReviewService.REVIEW_TABLE} r
        INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
          ON s."id" = r."submissionId"
        INNER JOIN ${ReviewService.SCORECARD_TABLE} sc
          ON sc."id" = r."scorecardId"
        WHERE s."challengeId" = ${challengeId}
          AND r."phaseId" = ${phaseId}
          AND s."memberId" IS NOT NULL
          AND s."id" IS NOT NULL
          AND COALESCE(r."finalScore", r."initialScore") IS NOT NULL
          AND (UPPER((r."status")::text) = 'COMPLETED' OR r."status" IS NULL)
          AND r."committed" = true
          AND UPPER((s."type")::text) = 'CHECKPOINT_SUBMISSION'
          AND GREATEST(
            COALESCE(r."finalScore", 0),
            COALESCE(r."initialScore", 0)
          ) >= COALESCE(sc."minimumPassingScore", sc."minScore", 50)
          AND GREATEST(
            COALESCE(r."finalScore", 0),
            COALESCE(r."initialScore", 0)
          ) > COALESCE(sc."minScore", 0)
        ORDER BY COALESCE(r."finalScore", r."initialScore") DESC,
                 s."submittedDate" ASC NULLS LAST,
                 s."id" ASC
        ${limitClause}
      `);

      const winners = this.selectUniqueCheckpointScores(rows, limit);

      void this.dbLogger.logAction('review.getTopCheckpointReviewScores', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          limit,
          rowsExamined: rows.length,
          winnersCount: winners.length,
        },
      });

      return winners;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getTopCheckpointReviewScores', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          limit,
          error: err.message,
        },
      });
      throw err;
    }
  }

  private selectUniqueMemberScoresFromSummations(
    rows: Array<{
      memberId: string | null;
      submissionId: string;
      aggregateScore: number | string | null;
    }>,
    limit: number,
  ): Array<{ memberId: string; submissionId: string; aggregateScore: number }> {
    const winners: Array<{
      memberId: string;
      submissionId: string;
      aggregateScore: number;
    }> = [];
    const seenMembers = new Set<string>();

    for (const row of rows) {
      const memberId = row.memberId?.trim();
      if (!memberId || seenMembers.has(memberId)) {
        continue;
      }

      const aggregateScore =
        typeof row.aggregateScore === 'string'
          ? Number(row.aggregateScore)
          : (row.aggregateScore ?? 0);

      if (Number.isNaN(aggregateScore)) {
        continue;
      }

      winners.push({
        memberId,
        submissionId: row.submissionId,
        aggregateScore,
      });
      seenMembers.add(memberId);

      if (winners.length >= limit) {
        break;
      }
    }

    return winners;
  }

  private selectUniqueCheckpointScores(
    rows: Array<{
      memberId: string | null;
      submissionId: string | null;
      score: number | string | null;
    }>,
    limit: number,
  ): Array<{
    memberId: string;
    submissionId: string;
    score: number;
  }> {
    if (!Array.isArray(rows) || limit <= 0) {
      return [];
    }

    const winners: Array<{
      memberId: string;
      submissionId: string;
      score: number;
    }> = [];

    const seenMembers = new Set<string>();
    const seenSubmissions = new Set<string>();

    for (const row of rows) {
      const memberId = row.memberId?.trim();
      const submissionId = row.submissionId?.trim();
      if (!memberId || !submissionId) {
        continue;
      }

      if (seenMembers.has(memberId) || seenSubmissions.has(submissionId)) {
        continue;
      }

      const scoreValue =
        typeof row.score === 'number' ? row.score : Number(row.score);
      if (!Number.isFinite(scoreValue)) {
        continue;
      }

      winners.push({
        memberId,
        submissionId,
        score: scoreValue,
      });

      seenMembers.add(memberId);
      seenSubmissions.add(submissionId);

      if (winners.length >= limit) {
        break;
      }
    }

    return winners;
  }

  private async deriveTopScoresFromSummaries(
    challengeId: string,
    limit: number,
  ): Promise<
    Array<{ memberId: string; submissionId: string; aggregateScore: number }>
  > {
    const summaries = await this.generateReviewSummaries(challengeId);
    if (!summaries.length) {
      return [];
    }

    const seenMembers = new Set<string>();
    const sortedSummaries = summaries
      .filter((summary) => summary.isPassing)
      .sort((a, b) => {
        if (b.aggregateScore !== a.aggregateScore) {
          return b.aggregateScore - a.aggregateScore;
        }

        const timeA = a.submittedDate?.getTime() ?? Number.POSITIVE_INFINITY;
        const timeB = b.submittedDate?.getTime() ?? Number.POSITIVE_INFINITY;
        if (timeA !== timeB) {
          return timeA - timeB;
        }

        return a.submissionId.localeCompare(b.submissionId);
      });

    const winners: Array<{
      memberId: string;
      submissionId: string;
      aggregateScore: number;
    }> = [];

    for (const summary of sortedSummaries) {
      const memberId = summary.memberId?.trim();
      if (!memberId || seenMembers.has(memberId)) {
        continue;
      }

      winners.push({
        memberId,
        submissionId: summary.submissionId,
        aggregateScore: summary.aggregateScore,
      });
      seenMembers.add(memberId);

      if (winners.length >= limit) {
        break;
      }
    }

    return winners;
  }

  async getActiveSubmissionIds(challengeId: string): Promise<string[]> {
    const query = Prisma.sql`
      SELECT "id"
      FROM ${ReviewService.SUBMISSION_TABLE}
      WHERE "challengeId" = ${challengeId}
        AND ("status" = 'ACTIVE' OR "status" IS NULL)
    `;

    try {
      const submissions =
        await this.prisma.$queryRaw<SubmissionRecord[]>(query);
      const submissionIds = submissions
        .map((record) => record.id)
        .filter(Boolean);

      void this.dbLogger.logAction('review.getActiveSubmissionIds', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: { submissionCount: submissionIds.length },
      });

      return submissionIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getActiveSubmissionIds', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: { error: err.message },
      });
      throw err;
    }
  }

  async getActiveContestSubmissions(
    challengeId: string,
  ): Promise<ActiveContestSubmission[]> {
    return this.getContestSubmissions(
      challengeId,
      false,
      'review.getActiveContestSubmissions',
    );
  }

  async getContestSubmissionsForLatestSelection(
    challengeId: string,
  ): Promise<ActiveContestSubmission[]> {
    return this.getContestSubmissions(
      challengeId,
      true,
      'review.getContestSubmissionsForLatestSelection',
    );
  }

  private async getContestSubmissions(
    challengeId: string,
    includeAiFailedReview: boolean,
    actionName:
      | 'review.getActiveContestSubmissions'
      | 'review.getContestSubmissionsForLatestSelection',
  ): Promise<ActiveContestSubmission[]> {
    const statusFilter = includeAiFailedReview
      ? Prisma.sql`
          AND (
            ranked."status" IS NULL
            OR ranked."status" = 'ACTIVE'
            OR ranked."status" = 'AI_FAILED_REVIEW'
          )
        `
      : Prisma.sql`
          AND (
            ranked."status" = 'ACTIVE'
            OR ranked."status" IS NULL
          )
        `;

    const query = Prisma.sql`
      SELECT
        ranked."id",
        ranked."memberId",
        ranked."submissionRank",
        ranked."submissionRank" = 1 AS "isLatest"
      FROM (
        SELECT
          s."id",
          s."memberId",
          s."isFileSubmission",
          s."virusScan",
          (s."status")::text AS "status",
          CAST(
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE(s."memberId", s."id")
              ORDER BY
                s."submittedDate" DESC NULLS LAST,
                s."createdAt" DESC NULLS LAST,
                s."updatedAt" DESC NULLS LAST,
                s."id" DESC
            ) AS INTEGER
          ) AS "submissionRank"
        FROM ${ReviewService.SUBMISSION_TABLE} s
        WHERE s."challengeId" = ${challengeId}
          AND UPPER(COALESCE((s."status")::text, 'ACTIVE')) <> 'DELETED'
          AND (
            s."type" IS NULL
            OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
          )
      ) ranked
      WHERE (
        ranked."isFileSubmission" = FALSE
        OR ranked."virusScan" = TRUE
      )
      ${statusFilter}
    `;

    try {
      const submissions = await this.prisma.$queryRaw<
        Array<{
          id: string;
          memberId: string | null;
          isLatest: boolean;
          submissionRank: number;
        }>
      >(query);

      const sanitized = submissions
        .filter((record) => Boolean(record?.id))
        .map((record) => ({
          id: record.id,
          memberId: record.memberId ?? null,
          isLatest: Boolean(record.isLatest),
          submissionRank: Number(record.submissionRank),
        }));

      void this.dbLogger.logAction(actionName, {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: { submissionCount: sanitized.length },
      });

      return sanitized;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction(actionName, {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: { error: err.message },
      });
      throw err;
    }
  }

  /** A configured AI gate with entries stays open until one can enter human review. */
  async isAiGatingAwaitingPass(
    challengeId: string,
    eligibleSubmissionIds: string[],
  ): Promise<boolean> {
    const [config] = await this.prisma.$queryRaw<
      Array<{ awaitingPass: boolean }>
    >(Prisma.sql`
      SELECT c."mode" = 'AI_GATING' AND NOT EXISTS (
        SELECT 1 FROM ${ReviewService.AI_REVIEW_DECISION_TABLE} d
        WHERE d."configId" = c."id"
          AND d."submissionId" = ANY(${eligibleSubmissionIds}::text[])
          AND d."status" IN ('PASSED', 'HUMAN_OVERRIDE')
          AND NOT d."submissionLocked"
      ) AS "awaitingPass"
      FROM ${ReviewService.AI_REVIEW_CONFIG_TABLE} c
      WHERE c."challengeId" = ${challengeId}
      ORDER BY c."version" DESC
      LIMIT 1
    `);
    return config?.awaitingPass ?? false;
  }

  async getActiveCheckpointSubmissions(
    challengeId: string,
  ): Promise<ActiveContestSubmission[]> {
    const query = Prisma.sql`
      SELECT
        ranked."id",
        ranked."memberId",
        ranked."submissionRank",
        ranked."submissionRank" = 1 AS "isLatest"
      FROM (
        SELECT
          s."id",
          s."memberId",
          s."isFileSubmission",
          s."virusScan",
          (s."status")::text AS "status",
          CAST(
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE(s."memberId", s."id")
              ORDER BY
                s."submittedDate" DESC NULLS LAST,
                s."createdAt" DESC NULLS LAST,
                s."updatedAt" DESC NULLS LAST,
                s."id" DESC
            ) AS INTEGER
          ) AS "submissionRank"
        FROM ${ReviewService.SUBMISSION_TABLE} s
        WHERE s."challengeId" = ${challengeId}
          AND UPPER(COALESCE((s."status")::text, 'ACTIVE')) <> 'DELETED'
          AND UPPER((s."type")::text) = 'CHECKPOINT_SUBMISSION'
      ) ranked
      WHERE (
        ranked."isFileSubmission" = FALSE
        OR ranked."virusScan" = TRUE
      )
        AND (ranked."status" = 'ACTIVE' OR ranked."status" IS NULL)
    `;

    try {
      const submissions = await this.prisma.$queryRaw<
        Array<{
          id: string;
          memberId: string | null;
          isLatest: boolean;
          submissionRank: number;
        }>
      >(query);

      const sanitized = submissions
        .filter((record) => Boolean(record?.id))
        .map((record) => ({
          id: record.id,
          memberId: record.memberId ?? null,
          isLatest: Boolean(record.isLatest),
          submissionRank: Number(record.submissionRank),
        }));

      void this.dbLogger.logAction('review.getActiveCheckpointSubmissions', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: { submissionCount: sanitized.length },
      });

      return sanitized;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getActiveCheckpointSubmissions', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: { error: err.message },
      });
      throw err;
    }
  }

  async getActiveCheckpointSubmissionIds(
    challengeId: string,
  ): Promise<string[]> {
    try {
      const submissions =
        await this.getActiveCheckpointSubmissions(challengeId);
      const submissionIds = submissions.map((record) => record.id);

      void this.dbLogger.logAction('review.getActiveCheckpointSubmissionIds', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: { submissionCount: submissionIds.length },
      });

      return submissionIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getActiveCheckpointSubmissionIds', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: { error: err.message },
      });
      throw err;
    }
  }

  /**
   * Returns checkpoint submission IDs that have a COMPLETED review for the provided screening scorecard
   * with a recorded score (final or raw) greater than or equal to the scorecard's minimumPassingScore.
   */
  async getCheckpointPassedSubmissionIds(
    challengeId: string,
    screeningScorecardId: string,
  ): Promise<string[]> {
    if (!challengeId || !screeningScorecardId) {
      return [];
    }

    const query = Prisma.sql`
      SELECT s."id"
      FROM ${ReviewService.SUBMISSION_TABLE} s
      INNER JOIN ${ReviewService.REVIEW_TABLE} r
        ON r."submissionId" = s."id"
      INNER JOIN ${ReviewService.SCORECARD_TABLE} sc
        ON sc."id" = r."scorecardId"
      WHERE s."challengeId" = ${challengeId}
        AND (s."status" = 'ACTIVE' OR s."status" IS NULL)
        AND UPPER((s."type")::text) = 'CHECKPOINT_SUBMISSION'
        AND r."scorecardId" = ${screeningScorecardId}
        AND UPPER((r."status")::text) = 'COMPLETED'
        AND GREATEST(
          COALESCE(r."finalScore", 0),
          COALESCE(r."initialScore", 0)
        ) >= COALESCE(sc."minimumPassingScore", sc."minScore", 50)
    `;

    try {
      const rows = await this.prisma.$queryRaw<SubmissionRecord[]>(query);
      const submissionIds = Array.from(
        new Set(rows.map((record) => record.id).filter(Boolean)),
      );

      void this.dbLogger.logAction('review.getCheckpointPassedSubmissionIds', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          screeningScorecardId,
          submissionCount: submissionIds.length,
        },
      });

      return submissionIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getCheckpointPassedSubmissionIds', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          screeningScorecardId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getFailedScreeningSubmissionIds(
    challengeId: string,
    screeningScorecardIds: string[],
  ): Promise<Set<string>> {
    const uniqueIds = Array.from(
      new Set(
        screeningScorecardIds
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (!challengeId || !uniqueIds.length) {
      return new Set();
    }

    const scorecardList = Prisma.join(uniqueIds.map((id) => Prisma.sql`${id}`));

    const query = Prisma.sql`
      SELECT DISTINCT s."id"
      FROM ${ReviewService.SUBMISSION_TABLE} s
      INNER JOIN ${ReviewService.REVIEW_TABLE} r
        ON r."submissionId" = s."id"
      INNER JOIN ${ReviewService.SCORECARD_TABLE} sc
        ON sc."id" = r."scorecardId"
      WHERE s."challengeId" = ${challengeId}
        AND (s."status" = 'ACTIVE' OR s."status" IS NULL)
        AND (
          s."type" IS NULL
          OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
        )
        AND r."scorecardId" IN (${scorecardList})
        AND (
          (
            UPPER((r."status")::text) = 'COMPLETED'
            AND GREATEST(
              COALESCE(r."finalScore", 0),
              COALESCE(r."initialScore", 0)
            ) < COALESCE(sc."minimumPassingScore", sc."minScore", 50)
          )
          OR UPPER((r."status")::text) = 'FAILED'
        )
    `;

    try {
      const rows = await this.prisma.$queryRaw<SubmissionRecord[]>(query);
      const failedIds = new Set(
        rows.map((record) => record.id).filter(Boolean),
      );

      void this.dbLogger.logAction('review.getFailedScreeningSubmissionIds', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          screeningScorecardCount: uniqueIds.length,
          failedSubmissionCount: failedIds.size,
        },
      });

      return failedIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getFailedScreeningSubmissionIds', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          screeningScorecardCount: uniqueIds.length,
          error: err.message,
        },
      });
      throw err;
    }
  }

  /**
   * Returns AI decision summaries for all active contest submissions in a challenge.
   * Used by `ChallengeCompletionService` to finalize AI_ONLY challenges in place of
   * human review summations.
   *
   * Picks the latest decision per submission (ordered by config version then decision
   * timestamp), filters out PENDING entries, and marks a submission as passing when
   * its decision status is PASSED or HUMAN_OVERRIDE.
   */
  async getAiDecisionSummaries(
    challengeId: string,
  ): Promise<SubmissionSummary[]> {
    if (!challengeId) {
      return [];
    }

    const query = Prisma.sql`
      WITH latest_submissions AS (
        SELECT
          s."id",
          s."legacySubmissionId",
          s."memberId",
          s."submittedDate",
          s."status",
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(s."memberId", s."id")
            ORDER BY
              s."submittedDate" DESC NULLS LAST,
              s."createdAt" DESC NULLS LAST,
              s."updatedAt" DESC NULLS LAST,
              s."id" DESC
          ) AS "submissionRank"
        FROM ${ReviewService.SUBMISSION_TABLE} s
        WHERE s."challengeId" = ${challengeId}
          AND UPPER(COALESCE((s."status")::text, 'ACTIVE')) <> 'DELETED'
          AND (
            s."type" IS NULL
            OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
          )
      ),
      ranked_decisions AS (
        SELECT
          s."memberId" AS "memberId",
          d."submissionId",
          d."totalScore",
          UPPER((d."status")::text) AS "status",
          c."minPassingThreshold",
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(s."memberId", s."id")
            ORDER BY
              c."version" DESC,
              COALESCE(d."finalizedAt", d."updatedAt", d."createdAt") DESC,
              d."id" DESC
          ) AS "rn"
        FROM latest_submissions s
        INNER JOIN ${ReviewService.AI_REVIEW_DECISION_TABLE} d
          ON d."submissionId" = s."id"
        INNER JOIN ${ReviewService.AI_REVIEW_CONFIG_TABLE} c
          ON c."id" = d."configId"
        WHERE s."submissionRank" = 1
          AND c."challengeId" = ${challengeId}
          AND UPPER((d."status")::text) != 'PENDING'
      )
      SELECT
        s."id"                   AS "submissionId",
        s."legacySubmissionId"   AS "legacySubmissionId",
        s."memberId"             AS "memberId",
        s."submittedDate"        AS "submittedDate",
        COALESCE(rd."totalScore", 0) AS "totalScore",
        rd."status"              AS "status",
        rd."minPassingThreshold" AS "minPassingThreshold"
      FROM latest_submissions s
      INNER JOIN ranked_decisions rd ON rd."submissionId" = s."id"
      WHERE s."submissionRank" = 1
        AND rd."rn" = 1
        AND UPPER(COALESCE((s."status")::text, '')) NOT IN ('DELETED', 'FAILED_SCREENING', 'AI_FAILED_REVIEW')
    `;

    try {
      const rows = await this.prisma.$queryRaw<
        {
          submissionId: string;
          legacySubmissionId: string | null;
          memberId: string | null;
          submittedDate: Date | null;
          totalScore: string | number;
          status: string;
          minPassingThreshold: string | number | null;
        }[]
      >(query);

      return rows.map((row) => {
        const rawScore = Number(row.totalScore);
        const aggregateScore = Number.isFinite(rawScore) ? rawScore : 0;
        const minPassingThreshold = Number(row.minPassingThreshold);
        const hasValidThreshold = Number.isFinite(minPassingThreshold);

        const isPassing = ReviewService.isAiDecisionPassing(
          row.status,
          aggregateScore,
          hasValidThreshold ? minPassingThreshold : null,
        );

        return {
          submissionId: row.submissionId,
          legacySubmissionId: row.legacySubmissionId ?? null,
          memberId: row.memberId ?? null,
          submittedDate: row.submittedDate ? new Date(row.submittedDate) : null,
          aggregateScore,
          scorecardId: null,
          scorecardLegacyId: null,
          passingScore: hasValidThreshold ? minPassingThreshold : 0,
          isPassing,
        };
      });
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getAiDecisionSummaries', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: { error: err.message },
      });
      throw err;
    }
  }

  async hasAiDecisionForSubmission(
    challengeId: string,
    submissionId: string,
  ): Promise<undefined | { status: string }> {
    if (!challengeId || !submissionId) {
      return undefined;
    }

    const query = Prisma.sql`
      SELECT d."status"::text
      FROM ${ReviewService.AI_REVIEW_DECISION_TABLE} d
      INNER JOIN ${ReviewService.AI_REVIEW_CONFIG_TABLE} c
        ON c."id" = d."configId"
      WHERE c."challengeId" = ${challengeId}
        AND d."submissionId" = ${submissionId}
        AND UPPER((d."status")::text) != 'PENDING'
      ORDER BY
        c."version" DESC,
        COALESCE(d."finalizedAt", d."updatedAt", d."createdAt") DESC,
        d."id" DESC
      LIMIT 1
    `;

    try {
      const rows = await this.prisma.$queryRaw<{ status: string }[]>(query);
      return rows.length > 0 ? rows[0] : undefined;
    } catch (error) {
      const err = error as Error;

      void this.dbLogger.logAction('review.hasAiDecisionForSubmission', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          submissionId,
          error: err.message,
        },
      });

      return undefined;
    }
  }

  async getAiFailedDecisionSubmissionIds(
    challengeId: string,
    submissionIds: string[],
  ): Promise<Set<string>> {
    const uniqueSubmissionIds = Array.from(
      new Set(
        submissionIds
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (!challengeId || !uniqueSubmissionIds.length) {
      return new Set();
    }

    const submissionList = Prisma.join(
      uniqueSubmissionIds.map((id) => Prisma.sql`${id}`),
    );

    const query = Prisma.sql`
      WITH ranked_decisions AS (
        SELECT
          d."submissionId" AS "submissionId",
          UPPER((d."status")::text) AS "decisionStatus",
          ROW_NUMBER() OVER (
            PARTITION BY d."submissionId"
            ORDER BY
              c."version" DESC,
              COALESCE(d."finalizedAt", d."updatedAt", d."createdAt") DESC,
              d."id" DESC
          ) AS "decisionRank"
        FROM ${ReviewService.AI_REVIEW_DECISION_TABLE} d
        INNER JOIN ${ReviewService.AI_REVIEW_CONFIG_TABLE} c
          ON c."id" = d."configId"
        WHERE c."challengeId" = ${challengeId}
          AND d."submissionId" IN (${submissionList})
      )
      SELECT "submissionId"
      FROM ranked_decisions
      WHERE "decisionRank" = 1
        AND "decisionStatus" IN ('FAILED', 'ERROR')
    `;

    try {
      const rows = await this.prisma.$queryRaw<AiFailedDecisionRecord[]>(query);
      const failedIds = new Set(
        rows.map((record) => record.submissionId).filter(Boolean),
      );

      void this.dbLogger.logAction('review.getAiFailedDecisionSubmissionIds', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          evaluatedSubmissionCount: uniqueSubmissionIds.length,
          aiFailedSubmissionCount: failedIds.size,
        },
      });

      return failedIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getAiFailedDecisionSubmissionIds', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          evaluatedSubmissionCount: uniqueSubmissionIds.length,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async markSubmissionsAsAiFailedReview(
    challengeId: string,
    submissionIds: string[],
  ): Promise<number> {
    const uniqueSubmissionIds = Array.from(
      new Set(
        submissionIds
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (!challengeId || !uniqueSubmissionIds.length) {
      return 0;
    }

    const submissionList = Prisma.join(
      uniqueSubmissionIds.map((id) => Prisma.sql`${id}`),
    );

    const query = Prisma.sql`
      UPDATE ${ReviewService.SUBMISSION_TABLE}
      SET
        "status" = 'AI_FAILED_REVIEW',
        "updatedAt" = NOW()
      WHERE "challengeId" = ${challengeId}
        AND "id" IN (${submissionList})
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) = 'ACTIVE'
        )
    `;

    try {
      const updated = await this.prisma.$executeRaw(query);

      void this.dbLogger.logAction('review.markSubmissionsAsAiFailedReview', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          submissionCount: uniqueSubmissionIds.length,
          updatedCount: updated,
        },
      });

      return updated;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.markSubmissionsAsAiFailedReview', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          submissionCount: uniqueSubmissionIds.length,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getPassedScreeningSubmissionIds(
    challengeId: string,
    screeningScorecardIds: string[],
  ): Promise<Set<string>> {
    const uniqueIds = Array.from(
      new Set(
        screeningScorecardIds
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (!challengeId || !uniqueIds.length) {
      return new Set();
    }

    const scorecardList = Prisma.join(uniqueIds.map((id) => Prisma.sql`${id}`));

    const query = Prisma.sql`
      SELECT DISTINCT s."id"
      FROM ${ReviewService.SUBMISSION_TABLE} s
      INNER JOIN ${ReviewService.REVIEW_TABLE} r
        ON r."submissionId" = s."id"
      INNER JOIN ${ReviewService.SCORECARD_TABLE} sc
        ON sc."id" = r."scorecardId"
      WHERE s."challengeId" = ${challengeId}
        AND (s."status" = 'ACTIVE' OR s."status" IS NULL)
        AND (
          s."type" IS NULL
          OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
        )
        AND r."scorecardId" IN (${scorecardList})
        AND (
          (
            UPPER((r."status")::text) = 'COMPLETED'
            AND GREATEST(
              COALESCE(r."finalScore", 0),
              COALESCE(r."initialScore", 0)
            ) >= COALESCE(sc."minimumPassingScore", sc."minScore", 50)
          )
          OR UPPER((r."status")::text) = 'PASSED'
          OR UPPER((r."status")::text) = 'APPROVED'
        )
    `;

    try {
      const rows = await this.prisma.$queryRaw<SubmissionRecord[]>(query);
      const passedIds = new Set(
        rows.map((record) => record.id).filter(Boolean),
      );

      void this.dbLogger.logAction('review.getPassedScreeningSubmissionIds', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          screeningScorecardCount: uniqueIds.length,
          passedSubmissionCount: passedIds.size,
        },
      });

      return passedIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getPassedScreeningSubmissionIds', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          screeningScorecardCount: uniqueIds.length,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getExistingReviewPairs(
    phaseId: string,
    challengeId?: string,
  ): Promise<Set<string>> {
    const query = Prisma.sql`
      SELECT "submissionId", "resourceId"
      FROM ${ReviewService.REVIEW_TABLE}
      WHERE "phaseId" = ${phaseId}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) NOT IN ('COMPLETED', 'NO_REVIEW')
        )
    `;

    try {
      const existing = await this.prisma.$queryRaw<ReviewRecord[]>(query);
      const result = new Set<string>();

      for (const record of existing) {
        if (!record.submissionId) {
          continue;
        }
        result.add(this.composeKey(record.resourceId, record.submissionId));
      }

      void this.dbLogger.logAction('review.getExistingReviewPairs', {
        challengeId: challengeId ?? null,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          pairCount: result.size,
        },
      });

      return result;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getExistingReviewPairs', {
        challengeId: challengeId ?? null,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getReviewerSubmissionPairs(challengeId: string): Promise<Set<string>> {
    if (!challengeId) {
      return new Set<string>();
    }

    const query = Prisma.sql`
      SELECT review."submissionId", review."resourceId"
      FROM ${ReviewService.REVIEW_TABLE} AS review
      INNER JOIN ${ReviewService.SUBMISSION_TABLE} AS submission
        ON submission."id" = review."submissionId"
      WHERE submission."challengeId" = ${challengeId}
    `;

    try {
      const records = await this.prisma.$queryRaw<ReviewRecord[]>(query);
      const result = new Set<string>();

      for (const record of records) {
        if (!record.submissionId || !record.resourceId) {
          continue;
        }

        result.add(this.composeKey(record.resourceId, record.submissionId));
      }

      void this.dbLogger.logAction('review.getReviewerSubmissionPairs', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          pairCount: result.size,
        },
      });

      return result;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getReviewerSubmissionPairs', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getPendingReviewCount(
    phaseId: string,
    challengeId?: string,
  ): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.REVIEW_TABLE}
      WHERE "phaseId" = ${phaseId}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) NOT IN ('COMPLETED', 'NO_REVIEW')
        )
    `;

    try {
      const [record] = await this.prisma.$queryRaw<PendingCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getPendingReviewCount', {
        challengeId: challengeId ?? null,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          pendingCount: count,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getPendingReviewCount', {
        challengeId: challengeId ?? null,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  /**
   * Summarizes Marathon Match review readiness for the latest active contest
   * submissions in one review phase.
   * @param challengeId Challenge containing the latest contest submissions.
   * @param phaseId Review phase that should contain one completed system review
   * for each latest submission.
   * @returns Counts for expected latest submissions, submissions with a review
   * record, submissions with a completed review, and submissions with a terminal
   * final score. Marathon Match closeout uses terminal final scores because
   * failed SYSTEM runs can leave review rows non-completed while still producing
   * final scoreboard data.
   * @throws Error when the readiness query fails.
   */
  async getMarathonMatchReviewReadiness(
    challengeId: string,
    phaseId: string,
  ): Promise<MarathonMatchReviewReadiness> {
    if (!challengeId || !phaseId) {
      return {
        expectedSubmissionCount: 0,
        reviewedSubmissionCount: 0,
        completedSubmissionCount: 0,
        finalScoreSubmissionCount: 0,
      };
    }

    const query = Prisma.sql`
      WITH latest_submissions AS (
        SELECT latest."id"
        FROM (
          SELECT
            s."id",
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE(s."memberId", s."id")
              ORDER BY
                s."submittedDate" DESC NULLS LAST,
                s."createdAt" DESC NULLS LAST,
                s."updatedAt" DESC NULLS LAST,
                s."id" DESC
            ) AS row_num
          FROM ${ReviewService.SUBMISSION_TABLE} s
          WHERE s."challengeId" = ${challengeId}
            AND (s."status" = 'ACTIVE' OR s."status" IS NULL)
            AND (
              s."type" IS NULL
              OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
            )
        ) latest
        WHERE latest.row_num = 1
      ),
      submission_review_status AS (
        SELECT
          ls."id" AS "submissionId",
          COUNT(r."id")::int AS "reviewCount",
          COUNT(*) FILTER (
            WHERE UPPER(COALESCE((r."status")::text, 'PENDING')) = 'COMPLETED'
          )::int AS "completedReviewCount"
        FROM latest_submissions ls
        LEFT JOIN ${ReviewService.REVIEW_TABLE} r
          ON r."submissionId" = ls."id"
         AND r."phaseId" = ${phaseId}
        GROUP BY ls."id"
      ),
      submission_score_status AS (
        SELECT
          ls."id" AS "submissionId",
          COUNT(rs."id") FILTER (
            WHERE rs."isFinal" = true
              AND rs."aggregateScore" IS NOT NULL
              AND UPPER(COALESCE(rs."metadata"::jsonb ->> 'testStatus', '')) <> 'IN PROGRESS'
              AND (
                UPPER(COALESCE(rs."metadata"::jsonb ->> 'testStatus', '')) = 'FAILED'
                OR NULLIF(rs."metadata"::jsonb ->> 'testProgress', '') IS NULL
                OR (
                  (rs."metadata"::jsonb ->> 'testProgress') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  AND (rs."metadata"::jsonb ->> 'testProgress')::numeric >= 1
                )
              )
          )::int AS "finalScoreCount"
        FROM latest_submissions ls
        LEFT JOIN ${ReviewService.REVIEW_SUMMATION_TABLE} rs
          ON rs."submissionId" = ls."id"
        GROUP BY ls."id"
      )
      SELECT
        COUNT(*)::int AS "expectedSubmissionCount",
        COUNT(*) FILTER (
          WHERE srs."reviewCount" > 0
        )::int AS "reviewedSubmissionCount",
        COUNT(*) FILTER (
          WHERE srs."completedReviewCount" > 0
        )::int AS "completedSubmissionCount",
        COUNT(*) FILTER (
          WHERE sss."finalScoreCount" > 0
        )::int AS "finalScoreSubmissionCount"
      FROM submission_review_status srs
      INNER JOIN submission_score_status sss
        ON sss."submissionId" = srs."submissionId"
    `;

    try {
      const [record] =
        await this.prisma.$queryRaw<MarathonMatchReviewReadinessRecord[]>(
          query,
        );
      const readiness = {
        expectedSubmissionCount: Number(record?.expectedSubmissionCount ?? 0),
        reviewedSubmissionCount: Number(record?.reviewedSubmissionCount ?? 0),
        completedSubmissionCount: Number(record?.completedSubmissionCount ?? 0),
        finalScoreSubmissionCount: Number(
          record?.finalScoreSubmissionCount ?? 0,
        ),
      };

      void this.dbLogger.logAction('review.getMarathonMatchReviewReadiness', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          ...readiness,
        },
      });

      return readiness;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getMarathonMatchReviewReadiness', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  /**
   * Ensures a pending review assignment exists for one reviewer/phase/submission
   * tuple.
   * @param submissionId Submission to review, or null for challenge-level reviews.
   * @param resourceId Reviewer resource that owns the assignment.
   * @param phaseId Phase instance that owns the assignment.
   * @param scorecardId Scorecard the pending assignment should use. The
   * assignment's review type is derived from this scorecard when possible.
   * @param challengeId Challenge used for audit logging.
   * @returns Whether a row was created and the reusable non-completed review ID,
   * if one should be dispatched.
   * @throws Error when the database insert, lookup, or scorecard correction fails.
   */
  async createPendingReview(
    submissionId: string | null,
    resourceId: string,
    phaseId: string,
    scorecardId: string,
    challengeId: string,
  ): Promise<{ created: boolean; reviewId: string | null }> {
    const resolvedReviewTypeId = Prisma.sql`
      (
        SELECT review_type."id"
        FROM ${ReviewService.SCORECARD_TABLE} scorecard
        INNER JOIN ${ReviewService.REVIEW_TYPE_TABLE} review_type
          ON review_type."isActive" = true
          AND regexp_replace(LOWER(review_type."name"), '[^a-z0-9]', '', 'g') =
            CASE (scorecard."type")::text
              WHEN 'SCREENING' THEN 'screening'
              WHEN 'CHECKPOINT_SCREENING' THEN 'checkpointscreening'
              WHEN 'REVIEW' THEN 'review'
              WHEN 'CHECKPOINT_REVIEW' THEN 'checkpointreview'
              WHEN 'ITERATIVE_REVIEW' THEN 'iterativereview'
              WHEN 'APPROVAL' THEN 'approval'
              WHEN 'SPECIFICATION_REVIEW' THEN 'specificationreview'
              WHEN 'POST_MORTEM' THEN 'postmortem'
              ELSE ''
            END
        WHERE scorecard."id" = ${scorecardId}
        ORDER BY review_type."id"
        LIMIT 1
      )
    `;
    const insert = Prisma.sql`
      INSERT INTO ${ReviewService.REVIEW_TABLE} (
        "resourceId",
        "phaseId",
        "submissionId",
        "scorecardId",
        "typeId",
        "status",
        "createdAt",
        "updatedAt"
      )
      SELECT
        ${resourceId},
        ${phaseId},
        ${submissionId},
        ${scorecardId},
        ${resolvedReviewTypeId},
        'PENDING',
        NOW(),
        NOW()
      WHERE NOT EXISTS (
        SELECT 1
        FROM ${ReviewService.REVIEW_TABLE} existing
        WHERE existing."resourceId" = ${resourceId}
          AND existing."phaseId" = ${phaseId}
          AND existing."submissionId" IS NOT DISTINCT FROM ${submissionId}
          AND (
            existing."status" IS NULL
            OR UPPER((existing."status")::text) != 'NO_REVIEW'
          )
      )
      RETURNING "id"
    `;

    try {
      const lockId = this.buildPendingReviewLockId(
        phaseId,
        resourceId,
        submissionId,
      );

      const { created, reviewId, pendingReviewIds } =
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            SELECT pg_advisory_xact_lock(${lockId})
          `);

          const insertedReviews =
            await tx.$queryRaw<Array<{ id: string }>>(insert);

          if (insertedReviews.length > 0) {
            return {
              created: true,
              reviewId: insertedReviews[0]?.id ?? null,
              pendingReviewIds: insertedReviews.map((row) => row.id),
            };
          }

          const existingPendingReviews = await tx.$queryRaw<
            Array<{
              id: string;
              scorecardId: string | null;
              status: string | null;
              typeId: string | null;
            }>
          >(Prisma.sql`
            SELECT
              existing."id",
              existing."scorecardId" AS "scorecardId",
              existing."status"::text AS "status",
              existing."typeId" AS "typeId"
            FROM ${ReviewService.REVIEW_TABLE} existing
            WHERE existing."resourceId" = ${resourceId}
              AND existing."phaseId" = ${phaseId}
              AND existing."submissionId" IS NOT DISTINCT FROM ${submissionId}
              AND (
                existing."status" IS NULL
                OR UPPER((existing."status")::text) != 'NO_REVIEW'
              )
            ORDER BY
              CASE
                WHEN UPPER(COALESCE((existing."status")::text, 'PENDING')) = 'COMPLETED'
                  THEN 1
                ELSE 0
              END,
              existing."createdAt" DESC,
              existing."id" DESC
            LIMIT 10
          `);

          const reusableReviews = existingPendingReviews.filter(
            (row) => row.status?.trim().toUpperCase() !== 'COMPLETED',
          );
          const reusableReview = reusableReviews[0] ?? null;

          if (
            reusableReview &&
            (reusableReview.scorecardId !== scorecardId ||
              !reusableReview.typeId)
          ) {
            await tx.$executeRaw(Prisma.sql`
              UPDATE ${ReviewService.REVIEW_TABLE}
              SET
                "scorecardId" = ${scorecardId},
                "typeId" = COALESCE(${resolvedReviewTypeId}, "typeId"),
                "updatedAt" = NOW()
              WHERE "id" = ${reusableReview.id}
                AND (
                  "status" IS NULL
                  OR UPPER(("status")::text) NOT IN ('COMPLETED', 'NO_REVIEW')
                )
            `);
          }

          return {
            created: false,
            reviewId: reusableReview?.id ?? null,
            pendingReviewIds: reusableReviews.map((row) => row.id),
          };
        });

      void this.dbLogger.logAction('review.createPendingReview', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          resourceId,
          submissionId,
          phaseId,
          scorecardId,
          created,
          reviewId,
          pendingReviewIds,
        },
      });

      return { created, reviewId };
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.createPendingReview', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          resourceId,
          submissionId,
          phaseId,
          scorecardId,
          error: err.message,
          errorStack: err.stack ?? null,
        },
      });
      throw err;
    }
  }

  async updatePendingReviewScorecards(
    challengeId: string,
    phaseId: string,
    scorecardId: string | null,
  ): Promise<number> {
    const trimmedPhaseId = phaseId?.trim();
    const trimmedScorecardId = scorecardId?.trim();

    if (!trimmedPhaseId || !trimmedScorecardId) {
      return 0;
    }

    const query = Prisma.sql`
      UPDATE ${ReviewService.REVIEW_TABLE}
      SET
        "scorecardId" = ${trimmedScorecardId},
        "updatedAt" = NOW()
      WHERE "phaseId" = ${trimmedPhaseId}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) = 'PENDING'
        )
        AND (
          "scorecardId" IS DISTINCT FROM ${trimmedScorecardId}
        )
    `;

    try {
      const updated = await this.prisma.$executeRaw(query);

      void this.dbLogger.logAction('review.updatePendingReviewScorecards', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId: trimmedPhaseId,
          scorecardId: trimmedScorecardId,
          updatedCount: updated,
        },
      });

      return updated;
    } catch (error) {
      const err = error as Error;

      void this.dbLogger.logAction('review.updatePendingReviewScorecards', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId: trimmedPhaseId,
          scorecardId: trimmedScorecardId,
          error: err.message,
        },
      });

      throw err;
    }
  }

  async deletePendingReviewsExceptSubmissions(
    challengeId: string,
    phaseId: string,
    submissionIds: string[],
  ): Promise<number> {
    const trimmedPhaseId = phaseId?.trim();
    const validSubmissionIds = Array.from(
      new Set(
        submissionIds
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (!trimmedPhaseId) {
      return 0;
    }

    const submissionFilter =
      validSubmissionIds.length > 0
        ? Prisma.sql`
            AND "submissionId" IS NOT NULL
            AND "submissionId" NOT IN (
              ${Prisma.join(validSubmissionIds.map((id) => Prisma.sql`${id}`))}
            )
          `
        : Prisma.sql`
            AND "submissionId" IS NOT NULL
          `;

    const query = Prisma.sql`
      DELETE FROM ${ReviewService.REVIEW_TABLE}
      WHERE "phaseId" = ${trimmedPhaseId}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) = 'PENDING'
        )
        ${submissionFilter}
    `;

    try {
      const deleted = await this.prisma.$executeRaw(query);

      void this.dbLogger.logAction(
        'review.deletePendingReviewsExceptSubmissions',
        {
          challengeId,
          status: 'SUCCESS',
          source: ReviewService.name,
          details: {
            phaseId: trimmedPhaseId,
            retainedSubmissionCount: validSubmissionIds.length,
            deletedCount: deleted,
          },
        },
      );

      return deleted;
    } catch (error) {
      const err = error as Error;

      void this.dbLogger.logAction(
        'review.deletePendingReviewsExceptSubmissions',
        {
          challengeId,
          status: 'ERROR',
          source: ReviewService.name,
          details: {
            phaseId: trimmedPhaseId,
            retainedSubmissionCount: validSubmissionIds.length,
            error: err.message,
          },
        },
      );

      throw err;
    }
  }

  async deletePendingReviewsForResource(
    phaseId: string,
    resourceId: string,
    challengeId: string,
  ): Promise<number> {
    const query = Prisma.sql`
      DELETE FROM ${ReviewService.REVIEW_TABLE}
      WHERE "phaseId" = ${phaseId}
        AND "resourceId" = ${resourceId}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) = 'PENDING'
        )
    `;

    try {
      const deleted = await this.prisma.$executeRaw(query);

      void this.dbLogger.logAction('review.deletePendingReviewsForResource', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          resourceId,
          deletedCount: deleted,
        },
      });

      return deleted;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.deletePendingReviewsForResource', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          resourceId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async deleteStalePendingSubmissionReviews(
    phaseId: string,
    challengeId: string,
    allowedSubmissionIds: string[],
  ): Promise<number> {
    const trimmedPhaseId = phaseId?.trim();

    if (!trimmedPhaseId || !challengeId) {
      return 0;
    }

    const normalizedSubmissionIds = Array.from(
      new Set(
        (allowedSubmissionIds ?? [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => id.length > 0),
      ),
    );

    // CRITICAL: If no allowed submissions are provided, log a warning and return early.
    // This prevents accidental deletion of all reviews due to incomplete WHERE clause.
    if (!normalizedSubmissionIds.length) {
      void this.dbLogger.logAction(
        'review.deleteStalePendingSubmissionReviews',
        {
          challengeId,
          status: 'INFO',
          source: ReviewService.name,
          details: {
            phaseId: trimmedPhaseId,
            reason: 'empty-allowed-submission-ids',
            message: `deleteStalePendingSubmissionReviews called with empty allowedSubmissionIds for phase ${trimmedPhaseId} on challenge ${challengeId}. Skipping deletion to prevent unintended data loss.`,
            allowedSubmissionCount: 0,
            deletedCount: 0,
          },
        },
      );
      return 0;
    }

    const allowedCondition = Prisma.sql`AND "submissionId" NOT IN (
      ${Prisma.join(normalizedSubmissionIds.map((id) => Prisma.sql`${id}`))}
    )`;

    const query = Prisma.sql`
      DELETE FROM ${ReviewService.REVIEW_TABLE}
      WHERE "phaseId" = ${trimmedPhaseId}
        AND "submissionId" IS NOT NULL
        AND "submissionId" IN (
          SELECT "id"
          FROM ${ReviewService.SUBMISSION_TABLE}
          WHERE "challengeId" = ${challengeId}
        )
        ${allowedCondition}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) NOT IN ('COMPLETED', 'NO_REVIEW')
        )
    `;

    try {
      const deleted = await this.prisma.$executeRaw(query);

      void this.dbLogger.logAction(
        'review.deleteStalePendingSubmissionReviews',
        {
          challengeId,
          status: 'SUCCESS',
          source: ReviewService.name,
          details: {
            phaseId: trimmedPhaseId,
            allowedSubmissionCount: normalizedSubmissionIds.length,
            deletedCount: deleted,
          },
        },
      );

      return deleted;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction(
        'review.deleteStalePendingSubmissionReviews',
        {
          challengeId,
          status: 'ERROR',
          source: ReviewService.name,
          details: {
            phaseId: trimmedPhaseId,
            allowedSubmissionCount: normalizedSubmissionIds.length,
            error: err.message,
          },
        },
      );
      throw err;
    }
  }

  async reassignPendingReviewsToResource(
    phaseId: string,
    resourceId: string,
    challengeId: string,
  ): Promise<number> {
    const trimmedPhaseId = phaseId?.trim();
    const trimmedResourceId = resourceId?.trim();

    if (!trimmedPhaseId || !trimmedResourceId) {
      return 0;
    }

    const query = Prisma.sql`
      UPDATE ${ReviewService.REVIEW_TABLE}
      SET
        "resourceId" = ${trimmedResourceId},
        "updatedAt" = NOW()
      WHERE "phaseId" = ${trimmedPhaseId}
        AND (
          "status" IS NULL
          OR UPPER(("status")::text) NOT IN ('COMPLETED', 'NO_REVIEW')
        )
        AND (
          "resourceId" IS DISTINCT FROM ${trimmedResourceId}
        )
    `;

    try {
      const reassigned = await this.prisma.$executeRaw(query);

      void this.dbLogger.logAction('review.reassignPendingReviewsToResource', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId: trimmedPhaseId,
          resourceId: trimmedResourceId,
          reassignedCount: reassigned,
        },
      });

      return reassigned;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.reassignPendingReviewsToResource', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId: trimmedPhaseId,
          resourceId: trimmedResourceId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getActiveSubmissionCount(challengeId: string): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.SUBMISSION_TABLE}
      WHERE "challengeId" = ${challengeId}
        AND (
          "status" = 'ACTIVE'
          OR "status" IS NULL
        )
    `;

    try {
      const [record] = await this.prisma.$queryRaw<PendingCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getActiveSubmissionCount', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          submissionCount: count,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getActiveSubmissionCount', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getAllSubmissionIdsOrdered(challengeId: string): Promise<string[]> {
    const query = Prisma.sql`
      SELECT "id"
      FROM ${ReviewService.SUBMISSION_TABLE}
      WHERE "challengeId" = ${challengeId}
      ORDER BY "submittedDate" ASC NULLS LAST, "createdAt" ASC, "id" ASC
    `;

    try {
      const submissions =
        await this.prisma.$queryRaw<SubmissionRecord[]>(query);
      const submissionIds = submissions
        .map((record) => record.id)
        .filter(Boolean);

      void this.dbLogger.logAction('review.getAllSubmissionIdsOrdered', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          submissionCount: submissionIds.length,
        },
      });

      return submissionIds;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getAllSubmissionIdsOrdered', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getCompletedReviewCountForPhase(phaseId: string): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.REVIEW_TABLE}
      WHERE "phaseId" = ${phaseId}
        AND UPPER(("status")::text) = 'COMPLETED'
    `;

    try {
      const [record] = await this.prisma.$queryRaw<PendingCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getCompletedReviewCountForPhase', {
        challengeId: null,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          completedCount: count,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getCompletedReviewCountForPhase', {
        challengeId: null,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  /**
   * Loads final per-submission review summaries, preferring finalized review
   * summations and rebuilding from committed reviews only when summations are
   * missing or need standard passing-score repair.
   * @param challengeId Challenge whose final review summaries should be loaded.
   * @param options Summary loading options. `preserveFinalSummations` keeps
   * stored summations intact for challenge types that do not use minimum scores.
   * @returns Per-submission final scores and passing metadata.
   * @throws Error when review DB reads or summation rebuild writes fail.
   *
   * Used by final challenge completion, approval review assignment, and top
   * review score derivation to rank eligible submissions.
   */
  async generateReviewSummaries(
    challengeId: string,
    options: GenerateReviewSummaryOptions = {},
  ): Promise<SubmissionSummary[]> {
    if (!challengeId) {
      return [];
    }

    let summaries = await this.getSummariesFromReviewSummations(challengeId);
    let usedRebuild = false;

    if (!summaries.length) {
      summaries = await this.rebuildSummariesFromReviews(challengeId);
      usedRebuild = summaries.length > 0;
    } else if (
      !options.preserveFinalSummations &&
      summaries.every((summary) => !summary.isPassing)
    ) {
      const recalculatedSummaries =
        await this.fetchSummariesFromReviews(challengeId);
      const hasRecalculatedSummaries = recalculatedSummaries.length > 0;
      const recalculatedHasPassing = recalculatedSummaries.some(
        (summary) => summary.isPassing,
      );

      const summariesDiffer =
        hasRecalculatedSummaries &&
        !this.areSummariesEquivalent(summaries, recalculatedSummaries);

      if (
        hasRecalculatedSummaries &&
        (recalculatedHasPassing || summariesDiffer)
      ) {
        await this.replaceReviewSummations(challengeId, recalculatedSummaries);
        summaries = recalculatedSummaries;
        usedRebuild = true;
      }
    }

    void this.dbLogger.logAction('review.generateReviewSummaries', {
      challengeId,
      status: 'SUCCESS',
      source: ReviewService.name,
      details: {
        submissionCount: summaries.length,
        passingCount: summaries.filter((summary) => summary.isPassing).length,
        rebuiltFromReviews: usedRebuild,
      },
    });

    return summaries;
  }

  private async getSummariesFromReviewSummations(
    challengeId: string,
  ): Promise<SubmissionSummary[]> {
    const rows = await this.prisma.$queryRaw<
      ReviewSummationSummaryRecord[]
    >(Prisma.sql`
        SELECT
          s."id" AS "submissionId",
          s."legacySubmissionId" AS "legacySubmissionId",
          s."memberId" AS "memberId",
          s."submittedDate" AS "submittedDate",
          rs."aggregateScore" AS "aggregateScore",
          rs."scorecardId" AS "scorecardId",
          rs."scorecardLegacyId" AS "scorecardLegacyId",
          rs."isPassing" AS "isPassing",
          sc."minimumPassingScore" AS "minimumPassingScore"
        FROM ${ReviewService.REVIEW_SUMMATION_TABLE} rs
        INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
          ON s."id" = rs."submissionId"
        LEFT JOIN ${ReviewService.SCORECARD_TABLE} sc
          ON sc."id" = rs."scorecardId"
        WHERE s."challengeId" = ${challengeId}
          AND rs."isFinal" = true
          AND (
            s."type" IS NULL
            OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
          )
      `);

    if (!rows.length) {
      return [];
    }

    return rows.map((row) => {
      const rawAggregateScore = Number(row.aggregateScore);
      const hasAggregateScore = Number.isFinite(rawAggregateScore);
      const aggregateScore = hasAggregateScore ? rawAggregateScore : 0;
      const passingScore = this.resolvePassingScore(row.minimumPassingScore);
      const isPassing = hasAggregateScore
        ? rawAggregateScore >= passingScore
        : typeof row.isPassing === 'boolean'
          ? row.isPassing
          : false;

      return {
        submissionId: row.submissionId,
        legacySubmissionId: row.legacySubmissionId ?? null,
        memberId: row.memberId ?? null,
        submittedDate: row.submittedDate ? new Date(row.submittedDate) : null,
        aggregateScore,
        scorecardId: row.scorecardId ?? null,
        scorecardLegacyId: row.scorecardLegacyId ?? null,
        passingScore,
        isPassing,
      };
    });
  }

  private async fetchSummariesFromReviews(
    challengeId: string,
  ): Promise<SubmissionSummary[]> {
    const baseQuery = Prisma.sql`
      SELECT
        s."id" AS "submissionId",
        s."legacySubmissionId" AS "legacySubmissionId",
        s."memberId" AS "memberId",
        s."submittedDate" AS "submittedDate",
        r."finalScore" AS "finalScore",
        r."scorecardId" AS "scorecardId",
        sc."legacyId" AS "scorecardLegacyId",
        sc."minimumPassingScore" AS "minimumPassingScore",
        sc."type" AS "scorecardType",
        COALESCE(rt."name", r."typeId") AS "reviewTypeName"
      FROM ${ReviewService.SUBMISSION_TABLE} s
      LEFT JOIN ${ReviewService.REVIEW_TABLE} r
        ON r."submissionId" = s."id"
        AND (r."status"::text = 'COMPLETED')
        AND r."committed" = true
      LEFT JOIN ${ReviewService.SCORECARD_TABLE} sc
        ON sc."id" = r."scorecardId"
      LEFT JOIN ${ReviewService.REVIEW_TYPE_TABLE} rt
        ON rt."id" = r."typeId"
      WHERE s."challengeId" = ${challengeId}
        AND (
          s."type" IS NULL
          OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
        )
    `;

    const rows = await this.prisma.$queryRaw<ReviewAggregationRow[]>(baseQuery);
    if (!rows.length) {
      return [];
    }

    interface SubmissionAccumulator {
      submissionId: string;
      legacySubmissionId: string | null;
      memberId: string | null;
      submittedDate: Date | null;
      primarySum: number;
      primaryCount: number;
      primaryScorecardId: string | null;
      primaryScorecardLegacyId: string | null;
      primaryPassingScore: number | null;
      fallbackSum: number;
      fallbackCount: number;
      fallbackScorecardId: string | null;
      fallbackScorecardLegacyId: string | null;
      fallbackPassingScore: number | null;
    }

    const summariesBySubmission = new Map<string, SubmissionAccumulator>();

    for (const row of rows) {
      const submissionId = row.submissionId;
      if (!submissionId) {
        continue;
      }

      let accumulator = summariesBySubmission.get(submissionId);
      if (!accumulator) {
        accumulator = {
          submissionId,
          legacySubmissionId: row.legacySubmissionId ?? null,
          memberId: row.memberId ?? null,
          submittedDate: row.submittedDate ? new Date(row.submittedDate) : null,
          primarySum: 0,
          primaryCount: 0,
          primaryScorecardId: null,
          primaryScorecardLegacyId: null,
          primaryPassingScore: null,
          fallbackSum: 0,
          fallbackCount: 0,
          fallbackScorecardId: null,
          fallbackScorecardLegacyId: null,
          fallbackPassingScore: null,
        };
        summariesBySubmission.set(submissionId, accumulator);
      } else {
        if (!accumulator.legacySubmissionId && row.legacySubmissionId) {
          accumulator.legacySubmissionId = row.legacySubmissionId;
        }
        if (!accumulator.memberId && row.memberId) {
          accumulator.memberId = row.memberId;
        }
        if (!accumulator.submittedDate && row.submittedDate) {
          accumulator.submittedDate = new Date(row.submittedDate);
        }
      }

      const numericScore = Number(row.finalScore ?? Number.NaN);
      const hasScore = Number.isFinite(numericScore);
      const reviewTypeName = row.reviewTypeName ?? null;
      const scorecardType = row.scorecardType ?? null;

      if (hasScore && ReviewService.isFinalReviewType(reviewTypeName)) {
        accumulator.primarySum += numericScore;
        accumulator.primaryCount += 1;
        if (!accumulator.primaryScorecardId && row.scorecardId) {
          accumulator.primaryScorecardId = row.scorecardId;
        }
        if (!accumulator.primaryScorecardLegacyId && row.scorecardLegacyId) {
          accumulator.primaryScorecardLegacyId = row.scorecardLegacyId;
        }
        if (accumulator.primaryPassingScore === null) {
          accumulator.primaryPassingScore = this.resolvePassingScore(
            row.minimumPassingScore,
          );
        }
      } else if (
        hasScore &&
        ReviewService.isReviewScorecardType(scorecardType) &&
        !ReviewService.isScreeningReviewType(reviewTypeName)
      ) {
        accumulator.fallbackSum += numericScore;
        accumulator.fallbackCount += 1;
        if (!accumulator.fallbackScorecardId && row.scorecardId) {
          accumulator.fallbackScorecardId = row.scorecardId;
        }
        if (!accumulator.fallbackScorecardLegacyId && row.scorecardLegacyId) {
          accumulator.fallbackScorecardLegacyId = row.scorecardLegacyId;
        }
        if (accumulator.fallbackPassingScore === null) {
          accumulator.fallbackPassingScore = this.resolvePassingScore(
            row.minimumPassingScore,
          );
        }
      }
    }

    const summaries: SubmissionSummary[] = [];

    for (const accumulator of summariesBySubmission.values()) {
      let total = accumulator.primarySum;
      let count = accumulator.primaryCount;
      let scorecardId = accumulator.primaryScorecardId;
      let scorecardLegacyId = accumulator.primaryScorecardLegacyId;
      let passingScore = accumulator.primaryPassingScore;

      if (count === 0 && accumulator.fallbackCount > 0) {
        total = accumulator.fallbackSum;
        count = accumulator.fallbackCount;
        scorecardId = scorecardId ?? accumulator.fallbackScorecardId;
        scorecardLegacyId =
          scorecardLegacyId ?? accumulator.fallbackScorecardLegacyId;
        passingScore = passingScore ?? accumulator.fallbackPassingScore;
      }

      const resolvedPassingScore =
        passingScore ?? this.resolvePassingScore(null);
      const aggregateScore = count > 0 ? total / count : 0;

      summaries.push({
        submissionId: accumulator.submissionId,
        legacySubmissionId: accumulator.legacySubmissionId ?? null,
        memberId: accumulator.memberId ?? null,
        submittedDate: accumulator.submittedDate ?? null,
        aggregateScore,
        scorecardId: scorecardId ?? null,
        scorecardLegacyId: scorecardLegacyId ?? null,
        passingScore: resolvedPassingScore,
        isPassing: aggregateScore >= resolvedPassingScore,
      });
    }

    return summaries;
  }

  private async replaceReviewSummations(
    challengeId: string,
    summaries: SubmissionSummary[],
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`
          DELETE FROM ${ReviewService.REVIEW_SUMMATION_TABLE}
          WHERE "submissionId" IN (
            SELECT "id"
            FROM ${ReviewService.SUBMISSION_TABLE}
            WHERE "challengeId" = ${challengeId}
              AND (
                "type" IS NULL
                OR UPPER(("type")::text) = 'CONTEST_SUBMISSION'
              )
          )
        `,
      );

      for (const summary of summaries) {
        await tx.$executeRaw(
          Prisma.sql`
            INSERT INTO ${ReviewService.REVIEW_SUMMATION_TABLE} (
              "submissionId",
              "legacySubmissionId",
              "aggregateScore",
              "scorecardId",
              "scorecardLegacyId",
              "isPassing",
              "isFinal",
              "reviewedDate",
              "createdAt",
              "createdBy",
              "updatedAt",
              "updatedBy"
            )
            VALUES (
              ${summary.submissionId},
              ${summary.legacySubmissionId},
              ${summary.aggregateScore},
              ${summary.scorecardId},
              ${summary.scorecardLegacyId},
              ${summary.isPassing},
              true,
              ${now},
              ${now},
              'autopilot',
              ${now},
              'autopilot'
            )
          `,
        );
      }
    });
  }

  private async rebuildSummariesFromReviews(
    challengeId: string,
  ): Promise<SubmissionSummary[]> {
    const summaries = await this.fetchSummariesFromReviews(challengeId);
    if (!summaries.length) {
      return summaries;
    }

    await this.replaceReviewSummations(challengeId, summaries);

    return summaries;
  }

  /**
   * Load non-deleted contest submissions plus aggregated review data so completion can
   * derive one canonical `challengeResult` row per member.
   * @param challengeId Challenge whose contest submissions should be aggregated.
   * @param options.ignorePassingScore Treat every scored submission as having passed review.
   * @param options.useAiDecisionScores Use the latest finalized AI review decision score
   * for submissions with no human review score (AI-only challenges).
   * @returns Per-submission candidates including latest flags and review scores.
   * @throws Error when the review DB query fails.
   */
  private async getChallengeResultCandidates(
    challengeId: string,
    options: {
      ignorePassingScore?: boolean;
      useAiDecisionScores?: boolean;
    } = {},
  ): Promise<ChallengeResultCandidate[]> {
    if (!challengeId) {
      return [];
    }

    const aiDecisionSelect = options.useAiDecisionScores
      ? Prisma.sql`,
          aid."totalScore" AS "aiDecisionScore",
          aid."status" AS "aiDecisionStatus",
          aid."minPassingThreshold" AS "aiDecisionMinPassingThreshold"`
      : Prisma.empty;
    const aiDecisionJoin = options.useAiDecisionScores
      ? Prisma.sql`
        LEFT JOIN LATERAL (
          SELECT
            d."totalScore",
            UPPER((d."status")::text) AS "status",
            c."minPassingThreshold"
          FROM ${ReviewService.AI_REVIEW_DECISION_TABLE} d
          INNER JOIN ${ReviewService.AI_REVIEW_CONFIG_TABLE} c
            ON c."id" = d."configId"
          WHERE d."submissionId" = rs."id"
            AND c."challengeId" = ${challengeId}
            AND UPPER((d."status")::text) <> 'PENDING'
          ORDER BY
            c."version" DESC,
            COALESCE(d."finalizedAt", d."updatedAt", d."createdAt") DESC,
            d."id" DESC
          LIMIT 1
        ) aid ON true`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<ChallengeResultAggregationRow[]>(
      Prisma.sql`
        WITH ranked_submissions AS (
          SELECT
            s."id",
            s."memberId",
            s."submittedDate",
            s."createdAt",
            s."updatedAt",
            (s."status")::text AS "status",
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE(s."memberId", s."id")
              ORDER BY
                s."submittedDate" DESC NULLS LAST,
                s."createdAt" DESC NULLS LAST,
                s."updatedAt" DESC NULLS LAST,
                s."id" DESC
            ) AS "submissionRank"
          FROM ${ReviewService.SUBMISSION_TABLE} s
          WHERE s."challengeId" = ${challengeId}
            AND UPPER(COALESCE((s."status")::text, 'ACTIVE')) <> 'DELETED'
            AND (
              s."type" IS NULL
              OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
            )
        )
        SELECT
          rs."id" AS "submissionId",
          rs."memberId" AS "memberId",
          rs."submissionRank" AS "submissionRank",
          rs."submittedDate" AS "submittedDate",
          rs."createdAt" AS "createdAt",
          rs."updatedAt" AS "updatedAt",
          rs."status" AS "status",
          (rs."submissionRank" = 1) AS "isLatest",
          r."initialScore" AS "initialScore",
          r."finalScore" AS "finalScore",
          r."scorecardId" AS "scorecardId",
          sc."minimumPassingScore" AS "minimumPassingScore",
          COALESCE(rt."name", r."typeId") AS "reviewTypeName",
          sc."type" AS "scorecardType"${aiDecisionSelect}
        FROM ranked_submissions rs
        LEFT JOIN ${ReviewService.REVIEW_TABLE} r
          ON r."submissionId" = rs."id"
          AND UPPER(COALESCE((r."status")::text, 'COMPLETED')) = 'COMPLETED'
          AND r."committed" = true
        LEFT JOIN ${ReviewService.SCORECARD_TABLE} sc
          ON sc."id" = r."scorecardId"
        LEFT JOIN ${ReviewService.REVIEW_TYPE_TABLE} rt
          ON rt."id" = r."typeId"${aiDecisionJoin}
      `,
    );

    if (!rows.length) {
      return [];
    }

    interface ChallengeResultAccumulator {
      submissionId: string;
      memberId: string | null;
      submissionRank: number;
      submittedDate: Date | null;
      createdAt: Date | null;
      updatedAt: Date | null;
      status: string | null;
      isLatest: boolean;
      primaryInitialSum: number;
      primaryFinalSum: number;
      primaryCount: number;
      primaryPassingScore: number | null;
      fallbackInitialSum: number;
      fallbackFinalSum: number;
      fallbackCount: number;
      fallbackPassingScore: number | null;
      aiDecisionScore: number | null;
      aiDecisionStatus: string | null;
      aiDecisionMinPassingThreshold: number | null;
    }

    const candidatesBySubmission = new Map<
      string,
      ChallengeResultAccumulator
    >();

    for (const row of rows) {
      const submissionId = row.submissionId;
      if (!submissionId) {
        continue;
      }

      let accumulator = candidatesBySubmission.get(submissionId);
      if (!accumulator) {
        accumulator = {
          submissionId,
          memberId: row.memberId ?? null,
          submissionRank: Number(row.submissionRank),
          submittedDate: row.submittedDate ? new Date(row.submittedDate) : null,
          createdAt: row.createdAt ? new Date(row.createdAt) : null,
          updatedAt: row.updatedAt ? new Date(row.updatedAt) : null,
          status: row.status ?? null,
          isLatest: Boolean(row.isLatest),
          primaryInitialSum: 0,
          primaryFinalSum: 0,
          primaryCount: 0,
          primaryPassingScore: null,
          fallbackInitialSum: 0,
          fallbackFinalSum: 0,
          fallbackCount: 0,
          fallbackPassingScore: null,
          aiDecisionScore: ReviewService.toFiniteNumberOrNull(
            row.aiDecisionScore,
          ),
          aiDecisionStatus: row.aiDecisionStatus ?? null,
          aiDecisionMinPassingThreshold: ReviewService.toFiniteNumberOrNull(
            row.aiDecisionMinPassingThreshold,
          ),
        };
        candidatesBySubmission.set(submissionId, accumulator);
      }

      const normalizedInitialScore = Number(
        row.initialScore ?? row.finalScore ?? Number.NaN,
      );
      const normalizedFinalScore = Number(
        row.finalScore ?? row.initialScore ?? Number.NaN,
      );
      const hasScore =
        Number.isFinite(normalizedInitialScore) &&
        Number.isFinite(normalizedFinalScore);

      const reviewTypeName = row.reviewTypeName ?? null;
      const scorecardType = row.scorecardType ?? null;

      if (hasScore && ReviewService.isFinalReviewType(reviewTypeName)) {
        accumulator.primaryInitialSum += normalizedInitialScore;
        accumulator.primaryFinalSum += normalizedFinalScore;
        accumulator.primaryCount += 1;
        if (accumulator.primaryPassingScore === null) {
          accumulator.primaryPassingScore = this.resolvePassingScore(
            row.minimumPassingScore,
          );
        }
      } else if (
        hasScore &&
        ReviewService.isReviewScorecardType(scorecardType) &&
        !ReviewService.isScreeningReviewType(reviewTypeName)
      ) {
        accumulator.fallbackInitialSum += normalizedInitialScore;
        accumulator.fallbackFinalSum += normalizedFinalScore;
        accumulator.fallbackCount += 1;
        if (accumulator.fallbackPassingScore === null) {
          accumulator.fallbackPassingScore = this.resolvePassingScore(
            row.minimumPassingScore,
          );
        }
      }
    }

    const candidates: ChallengeResultCandidate[] = [];

    for (const accumulator of candidatesBySubmission.values()) {
      let initialSum = accumulator.primaryInitialSum;
      let finalSum = accumulator.primaryFinalSum;
      let count = accumulator.primaryCount;
      let passingScore = accumulator.primaryPassingScore;

      if (count === 0 && accumulator.fallbackCount > 0) {
        initialSum = accumulator.fallbackInitialSum;
        finalSum = accumulator.fallbackFinalSum;
        count = accumulator.fallbackCount;
        passingScore = accumulator.fallbackPassingScore;
      }

      const resolvedPassingScore =
        passingScore ?? this.resolvePassingScore(null);
      let initialScore = count > 0 ? initialSum / count : 0;
      let finalScore = count > 0 ? finalSum / count : 0;
      let passingScoreForCandidate = resolvedPassingScore;
      let passedReview =
        count > 0
          ? Boolean(options.ignorePassingScore) ||
            finalScore >= resolvedPassingScore
          : false;

      // AI-only challenges have no human review rows, so the finalized AI
      // decision is the authoritative score for every submitter (PM-6909).
      if (
        count === 0 &&
        options.useAiDecisionScores &&
        accumulator.aiDecisionScore !== null
      ) {
        initialScore = accumulator.aiDecisionScore;
        finalScore = accumulator.aiDecisionScore;
        passingScoreForCandidate =
          accumulator.aiDecisionMinPassingThreshold ?? 0;
        passedReview =
          Boolean(options.ignorePassingScore) ||
          ReviewService.isAiDecisionPassing(
            accumulator.aiDecisionStatus,
            accumulator.aiDecisionScore,
            accumulator.aiDecisionMinPassingThreshold,
          );
      }

      candidates.push({
        submissionId: accumulator.submissionId,
        memberId: accumulator.memberId,
        submissionRank: accumulator.submissionRank,
        submittedDate: accumulator.submittedDate,
        createdAt: accumulator.createdAt,
        updatedAt: accumulator.updatedAt,
        status: accumulator.status,
        isLatest: accumulator.isLatest,
        initialScore,
        finalScore,
        passingScore: passingScoreForCandidate,
        passedReview,
        validSubmission: isValidChallengeResultStatus(accumulator.status),
      });
    }

    return candidates;
  }

  /**
   * Build canonical review-api `challengeResult` rows for one completed
   * challenge without persisting them.
   * @param challengeId Challenge whose result rows should be built.
   * @param options Placement, per-member submission limit, rating, passing-score, and audit context for the rows.
   * @returns Canonical `challengeResult` rows keyed one-per-member.
   * @throws Error when review data cannot be loaded.
   */
  async buildChallengeResultRecordsForChallenge(
    challengeId: string,
    options: {
      placementWinners: ChallengeResultPlacementWinner[];
      allowUnlimitedSubmissions: boolean;
      maxSubmissionsPerMember?: number | null;
      rankAllSubmissions?: boolean;
      ignorePassingScore?: boolean;
      useAiDecisionScores?: boolean;
      ratedChallenge: boolean;
      actor: string;
      createdAt?: Date;
      updatedAt?: Date;
    },
  ): Promise<ChallengeResultRecord[]> {
    const candidates = await this.getChallengeResultCandidates(challengeId, {
      ignorePassingScore: options.ignorePassingScore,
      useAiDecisionScores: options.useAiDecisionScores,
    });
    const createdAt = options.createdAt ?? new Date();
    const updatedAt = options.updatedAt ?? createdAt;

    return buildChallengeResultRecords({
      challengeId,
      candidates,
      placementWinners: options.placementWinners,
      allowUnlimitedSubmissions: options.allowUnlimitedSubmissions,
      maxSubmissionsPerMember: options.maxSubmissionsPerMember,
      rankAllSubmissions: options.rankAllSubmissions,
      ratedChallenge: options.ratedChallenge,
      actor: options.actor,
      createdAt,
      updatedAt,
    });
  }

  /**
   * Upsert canonical review-api `challengeResult` rows for one challenge and
   * delete stale rows that no longer map to a participant outcome.
   * @param challengeId Challenge whose rows should be synchronized.
   * @param options Placement, per-member submission limit, rating, passing-score, and audit context for the rows.
   * @returns Summary of how many rows were built, upserted, and removed.
   * @throws Error when building or persisting rows fails.
   */
  async syncChallengeResultsForChallenge(
    challengeId: string,
    options: {
      placementWinners: ChallengeResultPlacementWinner[];
      allowUnlimitedSubmissions: boolean;
      maxSubmissionsPerMember?: number | null;
      rankAllSubmissions?: boolean;
      ignorePassingScore?: boolean;
      useAiDecisionScores?: boolean;
      ratedChallenge: boolean;
      actor: string;
      createdAt?: Date;
      updatedAt?: Date;
    },
  ): Promise<{
    rowsBuilt: number;
    rowsUpserted: number;
    staleRowsDeleted: number;
  }> {
    if (!challengeId) {
      return {
        rowsBuilt: 0,
        rowsUpserted: 0,
        staleRowsDeleted: 0,
      };
    }

    try {
      const rows = await this.buildChallengeResultRecordsForChallenge(
        challengeId,
        options,
      );

      if (!rows.length) {
        void this.dbLogger.logAction('review.syncChallengeResults', {
          challengeId,
          status: 'SUCCESS',
          source: ReviewService.name,
          details: {
            rowsBuilt: 0,
            rowsUpserted: 0,
            staleRowsDeleted: 0,
          },
        });
        return {
          rowsBuilt: 0,
          rowsUpserted: 0,
          staleRowsDeleted: 0,
        };
      }

      const uniqueUserIds = Array.from(
        new Set(rows.map((row) => row.userId).filter(Boolean)),
      );

      const staleRowsDeleted = await this.prisma.$transaction(async (tx) => {
        let deletedCount = 0;

        if (uniqueUserIds.length > 0) {
          deletedCount = await tx.$executeRaw(
            Prisma.sql`
              DELETE FROM ${ReviewService.CHALLENGE_RESULT_TABLE}
              WHERE "challengeId" = ${challengeId}
                AND "userId" NOT IN (
                  ${Prisma.join(uniqueUserIds.map((userId) => Prisma.sql`${userId}`))}
                )
            `,
          );
        }

        for (const row of rows) {
          await tx.$executeRaw(
            Prisma.sql`
              INSERT INTO ${ReviewService.CHALLENGE_RESULT_TABLE} (
                "challengeId",
                "userId",
                "submissionId",
                "initialScore",
                "finalScore",
                "placement",
                "rated",
                "passedReview",
                "validSubmission",
                "ratingOrder",
                "createdAt",
                "createdBy",
                "updatedAt",
                "updatedBy"
              )
              VALUES (
                ${row.challengeId},
                ${row.userId},
                ${row.submissionId},
                ${row.initialScore},
                ${row.finalScore},
                ${row.placement},
                ${row.rated},
                ${row.passedReview},
                ${row.validSubmission},
                ${row.ratingOrder},
                ${row.createdAt},
                ${row.createdBy},
                ${row.updatedAt},
                ${row.updatedBy}
              )
              ON CONFLICT ("challengeId", "userId") DO UPDATE
              SET
                "submissionId" = EXCLUDED."submissionId",
                "initialScore" = EXCLUDED."initialScore",
                "finalScore" = EXCLUDED."finalScore",
                "placement" = EXCLUDED."placement",
                "rated" = EXCLUDED."rated",
                "passedReview" = EXCLUDED."passedReview",
                "validSubmission" = EXCLUDED."validSubmission",
                "ratingOrder" = EXCLUDED."ratingOrder",
                "updatedAt" = EXCLUDED."updatedAt",
                "updatedBy" = EXCLUDED."updatedBy"
            `,
          );
        }

        return Number(deletedCount);
      });

      void this.dbLogger.logAction('review.syncChallengeResults', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          rowsBuilt: rows.length,
          rowsUpserted: rows.length,
          staleRowsDeleted,
          allowUnlimitedSubmissions: options.allowUnlimitedSubmissions,
          ratedChallenge: options.ratedChallenge,
        },
      });

      return {
        rowsBuilt: rows.length,
        rowsUpserted: rows.length,
        staleRowsDeleted,
      };
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.syncChallengeResults', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
          allowUnlimitedSubmissions: options.allowUnlimitedSubmissions,
          ratedChallenge: options.ratedChallenge,
        },
      });
      throw err;
    }
  }

  private composeKey(resourceId: string, submissionId: string): string {
    return `${resourceId}:${submissionId}`;
  }

  async getReviewById(reviewId: string): Promise<ReviewDetailRecord | null> {
    if (!reviewId) {
      return null;
    }

    const query = Prisma.sql`
      SELECT
        "id",
        "phaseId",
        "resourceId",
        "submissionId",
        "scorecardId",
        "finalScore" AS "score",
        "status"
      FROM ${ReviewService.REVIEW_TABLE}
      WHERE "id" = ${reviewId}
      LIMIT 1
    `;

    try {
      const [record] = await this.prisma.$queryRaw<ReviewDetailRecord[]>(query);

      void this.dbLogger.logAction('review.getReviewById', {
        challengeId: null,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          reviewId,
          found: Boolean(record),
          phaseId: record?.phaseId ?? null,
        },
      });

      return record ?? null;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getReviewById', {
        challengeId: null,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          reviewId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  /**
   * Finds the best completed review in a phase whose score meets the review
   * scorecard passing threshold.
   * @param challengeId Challenge that owns the submission under review.
   * @param phaseId Phase instance whose completed reviews should be searched.
   * @returns The highest scoring passing review, including submitter member id,
   * or null when no passing review exists.
   * @throws Error when the review database lookup fails.
   *
   * Used by First2Finish iterative-review reconciliation when the Kafka
   * review-completed event was missed but the phase later closes successfully.
   */
  async getLatestPassingReviewForPhase(
    challengeId: string,
    phaseId: string,
  ): Promise<PassingReviewDetailRecord | null> {
    if (!challengeId || !phaseId) {
      return null;
    }

    const query = Prisma.sql`
      SELECT
        r."id",
        r."phaseId",
        r."resourceId",
        r."submissionId",
        r."scorecardId",
        GREATEST(
          COALESCE(r."finalScore", 0),
          COALESCE(r."initialScore", 0)
        ) AS "score",
        r."status"::text AS "status",
        s."memberId" AS "submitterMemberId",
        COALESCE(sc."minimumPassingScore", sc."minScore", 50) AS "passingScore"
      FROM ${ReviewService.REVIEW_TABLE} r
      INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
        ON s."id" = r."submissionId"
      LEFT JOIN ${ReviewService.SCORECARD_TABLE} sc
        ON sc."id" = r."scorecardId"
      WHERE s."challengeId" = ${challengeId}
        AND r."phaseId" = ${phaseId}
        AND r."submissionId" IS NOT NULL
        AND UPPER(COALESCE((r."status")::text, 'PENDING')) = 'COMPLETED'
        AND GREATEST(
          COALESCE(r."finalScore", 0),
          COALESCE(r."initialScore", 0)
        ) >= COALESCE(sc."minimumPassingScore", sc."minScore", 50)
      ORDER BY
        GREATEST(
          COALESCE(r."finalScore", 0),
          COALESCE(r."initialScore", 0)
        ) DESC,
        s."submittedDate" ASC NULLS LAST,
        r."createdAt" ASC NULLS LAST,
        r."id" ASC
      LIMIT 1
    `;

    try {
      const [record] =
        await this.prisma.$queryRaw<PassingReviewDetailRecord[]>(query);

      void this.dbLogger.logAction('review.getLatestPassingReviewForPhase', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          phaseId,
          found: Boolean(record),
          reviewId: record?.id ?? null,
          submissionId: record?.submissionId ?? null,
          score: record?.score ?? null,
          passingScore: record?.passingScore ?? null,
        },
      });

      return record ?? null;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getLatestPassingReviewForPhase', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          phaseId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getScorecardPassingScore(scorecardId: string | null): Promise<number> {
    if (!scorecardId) {
      return 50;
    }

    const query = Prisma.sql`
      SELECT "minimumPassingScore"
      FROM "scorecard"
      WHERE "id" = ${scorecardId}
      LIMIT 1
    `;

    try {
      const [record] = await this.prisma.$queryRaw<ScorecardRecord[]>(query);
      const passingScore = this.resolvePassingScore(
        record?.minimumPassingScore ?? null,
      );

      void this.dbLogger.logAction('review.getScorecardPassingScore', {
        challengeId: null,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          scorecardId,
          passingScore,
          minimumPassingScore: record?.minimumPassingScore ?? null,
        },
      });

      return passingScore;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getScorecardPassingScore', {
        challengeId: null,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          scorecardId,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getScorecardIdByName(name: string): Promise<string | null> {
    if (!name) {
      return null;
    }

    const query = Prisma.sql`
      SELECT "id"
      FROM ${ReviewService.SCORECARD_TABLE}
      WHERE "name" = ${name}
      LIMIT 1
    `;

    try {
      const [record] =
        await this.prisma.$queryRaw<{ id: string | null }[]>(query);

      const id = record?.id ?? null;

      void this.dbLogger.logAction('review.getScorecardIdByName', {
        challengeId: null,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          name,
          scorecardId: id,
        },
      });

      return id;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getScorecardIdByName', {
        challengeId: null,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          name,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getPendingAppealCount(challengeId: string): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.APPEAL_TABLE} a
      INNER JOIN ${ReviewService.REVIEW_ITEM_COMMENT_TABLE} ric
        ON ric."id" = a."reviewItemCommentId"
      INNER JOIN ${ReviewService.REVIEW_ITEM_TABLE} ri
        ON ri."id" = ric."reviewItemId"
      INNER JOIN ${ReviewService.REVIEW_TABLE} r
        ON r."id" = ri."reviewId"
      INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
        ON s."id" = r."submissionId"
      LEFT JOIN ${ReviewService.APPEAL_RESPONSE_TABLE} ar
        ON ar."appealId" = a."id"
      WHERE s."challengeId" = ${challengeId}
        AND ar."id" IS NULL
    `;

    try {
      const [record] = await this.prisma.$queryRaw<AppealCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getPendingAppealCount', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          pendingAppeals: count,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getPendingAppealCount', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getPendingAiDecisionsEscalationsCount(
    challengeId: string,
  ): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.AI_REVIEW_DECISION_ESCALATION_TABLE} aides
      INNER JOIN ${ReviewService.AI_REVIEW_DECISION_TABLE} aid
        ON aid."id" = aides."aiReviewDecisionId"
      INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
        ON s."id" = aid."submissionId"
      WHERE s."challengeId" = ${challengeId}
        AND aides."status" = 'PENDING_APPROVAL'
    `;

    try {
      const [record] = await this.prisma.$queryRaw<PendingCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction(
        'review.getPendingAiDecisionsEscalationsCount',
        {
          challengeId,
          status: 'SUCCESS',
          source: ReviewService.name,
          details: {
            pendingAiDecisionsEscalations: count,
          },
        },
      );

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction(
        'review.getPendingAiDecisionsEscalationsCount',
        {
          challengeId,
          status: 'ERROR',
          source: ReviewService.name,
          details: {
            error: err.message,
          },
        },
      );
      throw err;
    }
  }

  /**
   * Counts AI review decisions in PENDING status for active contest submissions.
   * Used to block AI Review phase closure until all decisions are finalized.
   */
  async getPendingAiDecisionsCount(challengeId: string): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.AI_REVIEW_DECISION_TABLE} aid
      INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
        ON s."id" = aid."submissionId"
      WHERE s."challengeId" = ${challengeId}
        AND (s."status" = 'ACTIVE' OR s."status" IS NULL)
        AND (
          s."type" IS NULL
          OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
        )
        AND UPPER((aid."status")::text) = 'PENDING'
    `;

    try {
      const [record] = await this.prisma.$queryRaw<PendingCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getPendingAiDecisionsCount', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          pendingAiDecisions: count,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getPendingAiDecisionsCount', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
        },
      });
      throw err;
    }
  }

  async getInProgressAiWorkflowRunCount(
    challengeId: string,
    aiWorkflowIds: string[],
  ): Promise<number> {
    const normalizedWorkflowIds = Array.from(
      new Set(
        (aiWorkflowIds ?? [])
          .map((workflowId) => workflowId?.trim())
          .filter((workflowId): workflowId is string => Boolean(workflowId)),
      ),
    );

    if (!challengeId || normalizedWorkflowIds.length === 0) {
      return 0;
    }

    const inProgressStatuses = ['INIT', 'QUEUED', 'DISPATCHED', 'IN_PROGRESS'];

    const query = Prisma.sql`
      WITH latest_submissions AS (
        SELECT latest."id"
        FROM (
          SELECT
            s."id",
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE(s."memberId", s."id")
              ORDER BY
                s."submittedDate" DESC NULLS LAST,
                s."createdAt" DESC NULLS LAST,
                s."updatedAt" DESC NULLS LAST,
                s."id" DESC
            ) AS row_num
          FROM ${ReviewService.SUBMISSION_TABLE} s
          WHERE s."challengeId" = ${challengeId}
            AND (
              s."status" IS NULL
              OR s."status" = 'ACTIVE'
              OR s."status" = 'AI_FAILED_REVIEW'
            )
            AND (
              s."type" IS NULL
              OR UPPER((s."type")::text) = 'CONTEST_SUBMISSION'
            )
        ) latest
        WHERE latest.row_num = 1
      )
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.AI_WORKFLOW_RUN_TABLE} awr
      INNER JOIN latest_submissions ls
        ON ls."id" = awr."submissionId"
      WHERE awr."workflowId" IN (${Prisma.join(normalizedWorkflowIds)})
        AND UPPER((awr."status")::text) IN (${Prisma.join(inProgressStatuses)})
    `;

    try {
      const [record] = await this.prisma.$queryRaw<PendingCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getInProgressAiWorkflowRunCount', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          workflowCount: normalizedWorkflowIds.length,
          inProgressCount: count,
          latestSubmissionsOnly: true,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getInProgressAiWorkflowRunCount', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          workflowCount: normalizedWorkflowIds.length,
          error: err.message,
        },
      });
      throw err;
    }
  }

  async isInstantReviewEnabledForChallenge(
    challengeId: string,
  ): Promise<boolean> {
    if (!challengeId) {
      return false;
    }

    const query = Prisma.sql`
      SELECT c."instantReview" AS "instantReview"
      FROM ${ReviewService.AI_REVIEW_CONFIG_TABLE} c
      WHERE c."challengeId" = ${challengeId}
      ORDER BY c."version" DESC
      LIMIT 1
    `;

    try {
      const rows =
        await this.prisma.$queryRaw<Array<{ instantReview: boolean | null }>>(
          query,
        );
      const instantReview = rows?.[0]?.instantReview === true;

      void this.dbLogger.logAction(
        'review.isInstantReviewEnabledForChallenge',
        {
          challengeId,
          status: 'SUCCESS',
          source: ReviewService.name,
          details: { instantReview },
        },
      );

      return instantReview;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction(
        'review.isInstantReviewEnabledForChallenge',
        {
          challengeId,
          status: 'ERROR',
          source: ReviewService.name,
          details: { error: err.message },
        },
      );
      return false;
    }
  }

  async getTotalAppealCount(challengeId: string): Promise<number> {
    const query = Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM ${ReviewService.APPEAL_TABLE} a
      INNER JOIN ${ReviewService.REVIEW_ITEM_COMMENT_TABLE} ric
        ON ric."id" = a."reviewItemCommentId"
      INNER JOIN ${ReviewService.REVIEW_ITEM_TABLE} ri
        ON ri."id" = ric."reviewItemId"
      INNER JOIN ${ReviewService.REVIEW_TABLE} r
        ON r."id" = ri."reviewId"
      INNER JOIN ${ReviewService.SUBMISSION_TABLE} s
        ON s."id" = r."submissionId"
      WHERE s."challengeId" = ${challengeId}
    `;

    try {
      const [record] = await this.prisma.$queryRaw<AppealCountRecord[]>(query);
      const rawCount = Number(record?.count ?? 0);
      const count = Number.isFinite(rawCount) ? rawCount : 0;

      void this.dbLogger.logAction('review.getTotalAppealCount', {
        challengeId,
        status: 'SUCCESS',
        source: ReviewService.name,
        details: {
          totalAppeals: count,
        },
      });

      return count;
    } catch (error) {
      const err = error as Error;
      void this.dbLogger.logAction('review.getTotalAppealCount', {
        challengeId,
        status: 'ERROR',
        source: ReviewService.name,
        details: {
          error: err.message,
        },
      });
      throw err;
    }
  }

  private areSummariesEquivalent(
    current: SubmissionSummary[],
    next: SubmissionSummary[],
  ): boolean {
    if (current.length !== next.length) {
      return false;
    }

    const normalize = (summary: SubmissionSummary) => ({
      submissionId: summary.submissionId,
      legacySubmissionId: summary.legacySubmissionId ?? null,
      memberId: summary.memberId ?? null,
      submittedDate: summary.submittedDate
        ? summary.submittedDate.getTime()
        : null,
      aggregateScore: summary.aggregateScore,
      scorecardId: summary.scorecardId ?? null,
      scorecardLegacyId: summary.scorecardLegacyId ?? null,
      passingScore: summary.passingScore,
      isPassing: summary.isPassing,
    });

    const sortBySubmissionId = (
      a: ReturnType<typeof normalize>,
      b: ReturnType<typeof normalize>,
    ) => {
      if (a.submissionId === b.submissionId) {
        return 0;
      }
      return a.submissionId > b.submissionId ? 1 : -1;
    };

    const normalizedCurrent = current.map(normalize).sort(sortBySubmissionId);
    const normalizedNext = next.map(normalize).sort(sortBySubmissionId);

    return normalizedCurrent.every((entry, index) => {
      const other = normalizedNext[index];
      return (
        entry.submissionId === other.submissionId &&
        entry.legacySubmissionId === other.legacySubmissionId &&
        entry.memberId === other.memberId &&
        entry.submittedDate === other.submittedDate &&
        entry.aggregateScore === other.aggregateScore &&
        entry.scorecardId === other.scorecardId &&
        entry.scorecardLegacyId === other.scorecardLegacyId &&
        entry.passingScore === other.passingScore &&
        entry.isPassing === other.isPassing
      );
    });
  }
}
