import {
  AutopilotDbLoggerService,
  type AutopilotDbLogPayload,
} from '../autopilot/services/autopilot-db-logger.service';
import { ReviewPrismaService } from './review-prisma.service';
import { ReviewService } from './review.service';
import { selectSubmissionIdsWithinLimit } from '../autopilot/utils/submission-selection.utils';

type QueryRawMock = jest.Mock<Promise<unknown[]>, [unknown]>;
type ExecuteRawMock = jest.Mock<Promise<number>, [unknown?]>;
type TransactionCallback = (tx: {
  $executeRaw: ExecuteRawMock;
}) => Promise<unknown>;
type TransactionMock = jest.Mock<Promise<unknown>, [TransactionCallback]>;
type LogActionMock = jest.Mock<Promise<void>, [string, AutopilotDbLogPayload?]>;

const objectContaining = (sample: Record<string, unknown>): unknown =>
  expect.objectContaining(sample) as unknown;

describe('ReviewService', () => {
  const challengeId = 'challenge-1';

  let prismaMock: {
    $queryRaw: QueryRawMock;
    $executeRaw: ExecuteRawMock;
    $transaction: TransactionMock;
  };
  let dbLoggerMock: { logAction: LogActionMock };
  let service: ReviewService;

  beforeEach(() => {
    const executeRawMock: ExecuteRawMock = jest
      .fn<Promise<number>, [unknown?]>()
      .mockResolvedValue(0);
    prismaMock = {
      $queryRaw: jest.fn<Promise<unknown[]>, [unknown]>(),
      $executeRaw: executeRawMock,
      $transaction: jest
        .fn<Promise<unknown>, [TransactionCallback]>()
        .mockImplementation(
          async (callback: TransactionCallback): Promise<unknown> => {
            return callback({ $executeRaw: executeRawMock });
          },
        ),
    };
    dbLoggerMock = {
      logAction: jest.fn<Promise<void>, [string, AutopilotDbLogPayload?]>(),
    };

    service = new ReviewService(
      prismaMock as unknown as ReviewPrismaService,
      dbLoggerMock as unknown as AutopilotDbLoggerService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getTopFinalReviewScores', () => {
    it('returns winners from review summations when available', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          memberId: ' 123 ',
          submissionId: 'submission-1',
          aggregateScore: '98.5',
        },
        {
          memberId: '123',
          submissionId: 'submission-2',
          aggregateScore: 90,
        },
      ]);

      const winners = await service.getTopFinalReviewScores(challengeId, 2);

      expect(winners).toEqual([
        {
          memberId: '123',
          submissionId: 'submission-1',
          aggregateScore: 98.5,
        },
      ]);
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getTopFinalReviewScores',
        objectContaining({
          details: objectContaining({
            dataSource: 'reviewSummation',
            winnersCount: 1,
          }),
        }),
      );
    });

    it('falls back to generated summaries when summations are empty', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([]);

      const summariesSpy = jest
        .spyOn(service, 'generateReviewSummaries')
        .mockResolvedValue([
          {
            submissionId: 'submission-3',
            legacySubmissionId: null,
            memberId: '456',
            submittedDate: new Date('2024-01-01T00:00:00Z'),
            aggregateScore: 92,
            scorecardId: null,
            scorecardLegacyId: null,
            passingScore: 80,
            isPassing: true,
          },
          {
            submissionId: 'submission-4',
            legacySubmissionId: null,
            memberId: null,
            submittedDate: new Date('2024-01-02T00:00:00Z'),
            aggregateScore: 99,
            scorecardId: null,
            scorecardLegacyId: null,
            passingScore: 80,
            isPassing: true,
          },
        ]);

      const winners = await service.getTopFinalReviewScores(challengeId, 1);

      expect(summariesSpy).toHaveBeenCalledWith(challengeId);
      expect(winners).toEqual([
        {
          memberId: '456',
          submissionId: 'submission-3',
          aggregateScore: 92,
        },
      ]);
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getTopFinalReviewScores',
        objectContaining({
          details: objectContaining({
            dataSource: 'reviewSummaries',
            winnersCount: 1,
          }),
        }),
      );
    });
  });

  describe('getAiDecisionSummaries', () => {
    it('uses the latest submission per user when selecting AI decisions', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          submissionId: 'latest-submission',
          legacySubmissionId: 'legacy-latest',
          memberId: 'member-1',
          submittedDate: new Date('2024-01-02T00:00:00.000Z'),
          totalScore: '91.5',
          status: 'PASSED',
          minPassingThreshold: '80',
        },
      ]);

      const summaries = await service.getAiDecisionSummaries(challengeId);

      expect(summaries).toEqual([
        {
          submissionId: 'latest-submission',
          legacySubmissionId: 'legacy-latest',
          memberId: 'member-1',
          submittedDate: new Date('2024-01-02T00:00:00.000Z'),
          aggregateScore: 91.5,
          scorecardId: null,
          scorecardLegacyId: null,
          passingScore: 80,
          isPassing: true,
        },
      ]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('WITH latest_submissions AS');
      expect(sqlText).toContain('PARTITION BY COALESCE(s."memberId", s."id")');
      expect(sqlText).toContain('FROM latest_submissions s');
      expect(sqlText).toContain('rd."rn" = 1');
      expect(sqlText).toContain('s."submissionRank" = 1');
      expect(sqlText).toContain('PARTITION BY COALESCE(s."memberId", s."id")');
      expect(sqlText).toContain('INNER JOIN');
      expect(dbLoggerMock.logAction).not.toHaveBeenCalledWith(
        'review.getAiDecisionSummaries',
        expect.objectContaining({ status: 'ERROR' }),
      );
    });
  });

  describe('getActiveContestSubmissions', () => {
    it('keeps shared queries limited to active, virus-scan-eligible submissions', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'submission-1',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
        {
          id: 'submission-2',
          memberId: 'member-1',
          isLatest: true,
          submissionRank: 1,
        },
      ]);

      const submissions =
        await service.getActiveContestSubmissions(challengeId);

      expect(submissions).toEqual([
        {
          id: 'submission-1',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
        {
          id: 'submission-2',
          memberId: 'member-1',
          isLatest: true,
          submissionRank: 1,
        },
      ]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('ROW_NUMBER() OVER');
      expect(sqlText).toContain('AS "submissionRank"');
      expect(sqlText).toContain('COALESCE(s."memberId", s."id")');
      expect(sqlText).toContain('ranked."status" = \'ACTIVE\'');
      expect(sqlText).not.toContain('ranked."status" = \'AI_FAILED_REVIEW\'');
      expect(sqlText).toContain('ranked."isFileSubmission" = FALSE');
      expect(sqlText).toContain('OR ranked."virusScan" = TRUE');
      expect(sqlText.indexOf('ROW_NUMBER() OVER')).toBeLessThan(
        sqlText.indexOf('ranked."isFileSubmission" = FALSE'),
      );

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getActiveContestSubmissions',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            submissionCount: 2,
          }),
        }),
      );
    });

    it('does not promote an older active submission when the newer attempt failed screening', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'older-active-submission',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
      ]);

      const submissions =
        await service.getActiveContestSubmissions(challengeId);

      expect(submissions).toEqual([
        {
          id: 'older-active-submission',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
      ]);
      expect(selectSubmissionIdsWithinLimit(submissions, 1)).toEqual([]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';
      const rankedQueryEnd = sqlText.indexOf(') ranked');

      expect(sqlText).toContain('(s."status")::text AS "status"');
      expect(sqlText).toContain(
        "UPPER(COALESCE((s.\"status\")::text, 'ACTIVE')) <> 'DELETED'",
      );
      expect(rankedQueryEnd).toBeGreaterThan(sqlText.indexOf("<> 'DELETED'"));
      expect(sqlText.indexOf('ranked."status" = \'ACTIVE\'')).toBeGreaterThan(
        rankedQueryEnd,
      );
    });

    it('filters out rows without ids after querying eligible statuses', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { id: '', memberId: 'member-1', isLatest: false, submissionRank: 2 },
        {
          id: 'submission-2',
          memberId: null,
          isLatest: true,
          submissionRank: 1,
        },
      ]);

      const submissions =
        await service.getActiveContestSubmissions(challengeId);

      expect(submissions).toEqual([
        {
          id: 'submission-2',
          memberId: null,
          isLatest: true,
          submissionRank: 1,
        },
      ]);
    });
  });

  describe('getContestSubmissionsForLatestSelection', () => {
    it('includes AI_FAILED_REVIEW submissions when computing latest flags for phase review', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'submission-1',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
        {
          id: 'submission-2',
          memberId: 'member-1',
          isLatest: true,
          submissionRank: 1,
        },
      ]);

      const submissions =
        await service.getContestSubmissionsForLatestSelection(challengeId);

      expect(submissions).toEqual([
        {
          id: 'submission-1',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
        {
          id: 'submission-2',
          memberId: 'member-1',
          isLatest: true,
          submissionRank: 1,
        },
      ]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('ranked."status" = \'ACTIVE\'');
      expect(sqlText).toContain('ranked."status" = \'AI_FAILED_REVIEW\'');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getContestSubmissionsForLatestSelection',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            submissionCount: 2,
          }),
        }),
      );
    });
  });

  describe('getActiveCheckpointSubmissions', () => {
    it('returns per-member ranks calculated only from checkpoint submissions', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'checkpoint-2',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: '2',
        },
        {
          id: 'checkpoint-1',
          memberId: 'member-1',
          isLatest: true,
          submissionRank: '1',
        },
      ]);

      await expect(
        service.getActiveCheckpointSubmissions(challengeId),
      ).resolves.toEqual([
        {
          id: 'checkpoint-2',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
        {
          id: 'checkpoint-1',
          memberId: 'member-1',
          isLatest: true,
          submissionRank: 1,
        },
      ]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('ROW_NUMBER() OVER');
      expect(sqlText).toContain(
        'UPPER((s."type")::text) = \'CHECKPOINT_SUBMISSION\'',
      );
      expect(sqlText).toContain('AS "submissionRank"');
      expect(sqlText).toContain('s."isFileSubmission"');
      expect(sqlText).toContain('s."virusScan"');
      expect(sqlText).toContain('ranked."isFileSubmission" = FALSE');
      expect(sqlText).toContain('ranked."virusScan" = TRUE');
      expect(sqlText.indexOf('ROW_NUMBER() OVER')).toBeLessThan(
        sqlText.indexOf('ranked."isFileSubmission" = FALSE'),
      );
    });

    it('does not promote an older active checkpoint when the newer attempt failed screening', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'older-active-checkpoint',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
      ]);

      const submissions =
        await service.getActiveCheckpointSubmissions(challengeId);

      expect(submissions).toEqual([
        {
          id: 'older-active-checkpoint',
          memberId: 'member-1',
          isLatest: false,
          submissionRank: 2,
        },
      ]);
      expect(selectSubmissionIdsWithinLimit(submissions, 1)).toEqual([]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';
      const rankedQueryEnd = sqlText.indexOf(') ranked');

      expect(sqlText).toContain('(s."status")::text AS "status"');
      expect(sqlText).toContain(
        "UPPER(COALESCE((s.\"status\")::text, 'ACTIVE')) <> 'DELETED'",
      );
      expect(rankedQueryEnd).toBeGreaterThan(sqlText.indexOf("<> 'DELETED'"));
      expect(sqlText.indexOf('ranked."status" = \'ACTIVE\'')).toBeGreaterThan(
        rankedQueryEnd,
      );
    });
  });

  describe('getInProgressAiWorkflowRunCount', () => {
    it('counts only in-progress AI workflow runs for latest submissions', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ count: '4' }]);

      const count = await service.getInProgressAiWorkflowRunCount(challengeId, [
        'workflow-ai-1',
        'workflow-ai-2',
      ]);

      expect(count).toBe(4);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('WITH latest_submissions AS');
      expect(sqlText).toContain('ROW_NUMBER() OVER (');
      expect(sqlText).toContain('PARTITION BY COALESCE(s."memberId", s."id")');
      expect(sqlText).toContain('awr."workflowId" IN');
      expect(sqlText).toContain('UPPER((awr."status")::text) IN');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getInProgressAiWorkflowRunCount',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            workflowCount: 2,
            inProgressCount: 4,
            latestSubmissionsOnly: true,
          }),
        }),
      );
    });
  });

  describe('buildChallengeResultRecordsForChallenge', () => {
    const buildAiOnlyRow = (overrides: Record<string, unknown>) => ({
      submissionId: 'submission',
      memberId: '100',
      submissionRank: 1,
      submittedDate: new Date('2024-01-01T00:00:00.000Z'),
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      updatedAt: new Date('2024-01-01T00:00:00.000Z'),
      status: 'ACTIVE',
      isLatest: true,
      initialScore: null,
      finalScore: null,
      scorecardId: null,
      minimumPassingScore: null,
      reviewTypeName: null,
      scorecardType: null,
      aiDecisionScore: null,
      aiDecisionStatus: null,
      aiDecisionMinPassingThreshold: null,
      ...overrides,
    });

    const aiOnlyRows = () => [
      buildAiOnlyRow({
        submissionId: 'winner-submission',
        memberId: '101',
        aiDecisionScore: '92.5',
        aiDecisionStatus: 'PASSED',
        aiDecisionMinPassingThreshold: '70',
      }),
      buildAiOnlyRow({
        submissionId: 'runner-up-submission',
        memberId: '102',
        aiDecisionScore: '88',
        aiDecisionStatus: 'PASSED',
        aiDecisionMinPassingThreshold: '70',
      }),
      buildAiOnlyRow({
        submissionId: 'passing-non-winner-submission',
        memberId: '103',
        aiDecisionScore: 81.25,
        aiDecisionStatus: 'PASSED',
        aiDecisionMinPassingThreshold: 70,
      }),
      buildAiOnlyRow({
        submissionId: 'override-below-threshold-submission',
        memberId: '104',
        aiDecisionScore: 65,
        aiDecisionStatus: 'HUMAN_OVERRIDE',
        aiDecisionMinPassingThreshold: 70,
      }),
      buildAiOnlyRow({
        submissionId: 'failed-submission',
        memberId: '105',
        aiDecisionScore: 40,
        aiDecisionStatus: 'FAILED',
        aiDecisionMinPassingThreshold: 70,
      }),
      buildAiOnlyRow({
        submissionId: 'no-decision-submission',
        memberId: '106',
      }),
    ];

    const aiOnlyOptions = {
      placementWinners: [
        { userId: 101, placement: 1 },
        { userId: 102, placement: 2 },
      ],
      allowUnlimitedSubmissions: false,
      maxSubmissionsPerMember: 1,
      ratedChallenge: true,
      actor: 'autopilot',
      createdAt: new Date('2024-01-03T00:00:00.000Z'),
      updatedAt: new Date('2024-01-03T00:00:00.000Z'),
    };

    it('scores every AI-only submitter from the latest AI review decision', async () => {
      prismaMock.$queryRaw.mockResolvedValue(aiOnlyRows());

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        { ...aiOnlyOptions, useAiDecisionScores: true },
      );

      const byUser = new Map(records.map((record) => [record.userId, record]));
      expect(byUser.get('101')).toEqual(
        objectContaining({
          initialScore: 92.5,
          finalScore: 92.5,
          placement: 1,
          passedReview: true,
          rated: true,
          ratingOrder: 1,
        }),
      );
      expect(byUser.get('102')).toEqual(
        objectContaining({
          finalScore: 88,
          placement: 2,
          rated: true,
          ratingOrder: 2,
        }),
      );
      expect(byUser.get('103')).toEqual(
        objectContaining({
          finalScore: 81.25,
          placement: 0,
          passedReview: true,
          rated: true,
          ratingOrder: 3,
        }),
      );
      expect(byUser.get('104')).toEqual(
        objectContaining({
          finalScore: 65,
          passedReview: false,
          rated: false,
          ratingOrder: null,
        }),
      );
      expect(byUser.get('105')).toEqual(
        objectContaining({
          finalScore: 40,
          passedReview: false,
          rated: false,
        }),
      );
      expect(byUser.get('106')).toEqual(
        objectContaining({
          finalScore: 0,
          passedReview: false,
          rated: false,
        }),
      );

      const rawQuery = prismaMock.$queryRaw.mock.calls[0]?.[0] as {
        sql?: string;
        values?: unknown[];
      };
      expect(rawQuery.sql).toContain('"aiReviewDecision"');
      expect(rawQuery.sql).toContain('"aiDecisionScore"');
      expect(rawQuery.values).toContain(challengeId);
    });

    it('prefers human review scores over AI decision scores when both exist', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        buildAiOnlyRow({
          submissionId: 'human-reviewed-submission',
          memberId: '101',
          initialScore: 77,
          finalScore: 79,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Review',
          scorecardType: 'REVIEW',
          aiDecisionScore: 95,
          aiDecisionStatus: 'PASSED',
          aiDecisionMinPassingThreshold: 70,
        }),
      ]);

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        { ...aiOnlyOptions, useAiDecisionScores: true },
      );

      expect(records).toEqual([
        objectContaining({
          userId: '101',
          initialScore: 77,
          finalScore: 79,
          passedReview: true,
        }),
      ]);
    });

    it('does not read AI review decisions unless requested', async () => {
      prismaMock.$queryRaw.mockResolvedValue(aiOnlyRows());

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        aiOnlyOptions,
      );

      const byUser = new Map(records.map((record) => [record.userId, record]));
      expect(byUser.get('103')).toEqual(
        objectContaining({ finalScore: 0, passedReview: false, rated: false }),
      );
      expect(byUser.get('101')).toEqual(
        objectContaining({ finalScore: 0, placement: 1, rated: true }),
      );

      const rawQuery = prismaMock.$queryRaw.mock.calls[0]?.[0] as {
        sql?: string;
      };
      expect(rawQuery.sql).not.toContain('"aiReviewDecision"');
    });

    it('prefers the latest submission when submissions are limited', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          submissionId: 'older-submission',
          memberId: '123',
          submissionRank: 2,
          submittedDate: new Date('2024-01-01T00:00:00.000Z'),
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
          updatedAt: new Date('2024-01-01T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: false,
          initialScore: 99,
          finalScore: 99,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
        {
          submissionId: 'latest-submission',
          memberId: '123',
          submissionRank: 1,
          submittedDate: new Date('2024-01-02T00:00:00.000Z'),
          createdAt: new Date('2024-01-02T00:00:00.000Z'),
          updatedAt: new Date('2024-01-02T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 88,
          finalScore: 88,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
      ]);

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        {
          placementWinners: [{ userId: 123, placement: 1 }],
          allowUnlimitedSubmissions: false,
          maxSubmissionsPerMember: 1,
          ratedChallenge: true,
          actor: 'autopilot',
          createdAt: new Date('2024-01-03T00:00:00.000Z'),
          updatedAt: new Date('2024-01-03T00:00:00.000Z'),
        },
      );

      expect(records).toEqual([
        objectContaining({
          challengeId,
          userId: '123',
          submissionId: 'latest-submission',
          initialScore: 88,
          finalScore: 88,
          placement: 1,
          rated: true,
          passedReview: true,
          validSubmission: true,
          ratingOrder: 1,
        }),
      ]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0]?.[0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';
      expect(sqlText).toContain('AS "submissionRank"');
      expect(sqlText).toContain('(rs."submissionRank" = 1) AS "isLatest"');
    });

    it('selects the strongest reviewed submission only within a finite recent limit', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          submissionId: 'rank-three-submission',
          memberId: '123',
          submissionRank: '3',
          submittedDate: new Date('2023-12-31T00:00:00.000Z'),
          createdAt: new Date('2023-12-31T00:00:00.000Z'),
          updatedAt: new Date('2023-12-31T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: false,
          initialScore: 100,
          finalScore: 100,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
        {
          submissionId: 'rank-two-submission',
          memberId: '123',
          submissionRank: '2',
          submittedDate: new Date('2024-01-01T00:00:00.000Z'),
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
          updatedAt: new Date('2024-01-01T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: false,
          initialScore: 95,
          finalScore: 97,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
        {
          submissionId: 'rank-one-submission',
          memberId: '123',
          submissionRank: '1',
          submittedDate: new Date('2024-01-02T00:00:00.000Z'),
          createdAt: new Date('2024-01-02T00:00:00.000Z'),
          updatedAt: new Date('2024-01-02T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 80,
          finalScore: 82,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
      ]);

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        {
          placementWinners: [{ userId: 123, placement: 1 }],
          allowUnlimitedSubmissions: true,
          maxSubmissionsPerMember: 2,
          ratedChallenge: true,
          actor: 'autopilot',
          createdAt: new Date('2024-01-03T00:00:00.000Z'),
          updatedAt: new Date('2024-01-03T00:00:00.000Z'),
        },
      );

      expect(records).toEqual([
        objectContaining({
          submissionId: 'rank-two-submission',
          initialScore: 95,
          finalScore: 97,
          placement: 1,
        }),
      ]);
    });

    it('excludes deleted submissions before assigning completion ranks', async () => {
      prismaMock.$queryRaw.mockResolvedValue([]);

      await service.buildChallengeResultRecordsForChallenge(challengeId, {
        placementWinners: [],
        allowUnlimitedSubmissions: true,
        maxSubmissionsPerMember: 2,
        ratedChallenge: false,
        actor: 'autopilot',
      });

      const rawQuery = prismaMock.$queryRaw.mock.calls[0]?.[0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('WITH ranked_submissions AS');
      expect(sqlText).toContain(
        "UPPER(COALESCE((s.\"status\")::text, 'ACTIVE')) <> 'DELETED'",
      );
    });

    it('prefers the strongest passing submission when submissions are unlimited', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          submissionId: 'best-submission',
          memberId: '123',
          submissionRank: 2,
          submittedDate: new Date('2024-01-01T00:00:00.000Z'),
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
          updatedAt: new Date('2024-01-01T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: false,
          initialScore: 95,
          finalScore: 97,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
        {
          submissionId: 'latest-submission',
          memberId: '123',
          submissionRank: 1,
          submittedDate: new Date('2024-01-02T00:00:00.000Z'),
          createdAt: new Date('2024-01-02T00:00:00.000Z'),
          updatedAt: new Date('2024-01-02T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 80,
          finalScore: 82,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
      ]);

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        {
          placementWinners: [{ userId: 123, placement: 1 }],
          allowUnlimitedSubmissions: true,
          ratedChallenge: true,
          actor: 'autopilot',
          createdAt: new Date('2024-01-03T00:00:00.000Z'),
          updatedAt: new Date('2024-01-03T00:00:00.000Z'),
        },
      );

      expect(records).toEqual([
        objectContaining({
          challengeId,
          userId: '123',
          submissionId: 'best-submission',
          initialScore: 95,
          finalScore: 97,
          placement: 1,
          rated: true,
          passedReview: true,
          validSubmission: true,
          ratingOrder: 1,
        }),
      ]);
    });

    it('marks reviewed submissions as passing when passing-score checks are ignored', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          submissionId: 'low-score-submission',
          memberId: '123',
          submittedDate: new Date('2024-01-01T00:00:00.000Z'),
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
          updatedAt: new Date('2024-01-01T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 12,
          finalScore: 12,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
      ]);

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        {
          placementWinners: [],
          allowUnlimitedSubmissions: false,
          ignorePassingScore: true,
          ratedChallenge: true,
          actor: 'autopilot',
          createdAt: new Date('2024-01-03T00:00:00.000Z'),
          updatedAt: new Date('2024-01-03T00:00:00.000Z'),
        },
      );

      expect(records).toEqual([
        objectContaining({
          challengeId,
          userId: '123',
          submissionId: 'low-score-submission',
          initialScore: 12,
          finalScore: 12,
          placement: 0,
          rated: true,
          passedReview: true,
          validSubmission: true,
          ratingOrder: 1,
        }),
      ]);
    });

    it('fills non-winner placements from score order when all submissions should be ranked', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          submissionId: 'second-place-submission',
          memberId: '123',
          submittedDate: new Date('2024-01-01T00:00:00.000Z'),
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
          updatedAt: new Date('2024-01-01T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 12,
          finalScore: 12,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
        {
          submissionId: 'winner-submission',
          memberId: '456',
          submittedDate: new Date('2024-01-02T00:00:00.000Z'),
          createdAt: new Date('2024-01-02T00:00:00.000Z'),
          updatedAt: new Date('2024-01-02T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 24,
          finalScore: 24,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
      ]);

      const records = await service.buildChallengeResultRecordsForChallenge(
        challengeId,
        {
          placementWinners: [{ userId: 456, placement: 1 }],
          allowUnlimitedSubmissions: false,
          rankAllSubmissions: true,
          ignorePassingScore: true,
          ratedChallenge: true,
          actor: 'autopilot',
          createdAt: new Date('2024-01-03T00:00:00.000Z'),
          updatedAt: new Date('2024-01-03T00:00:00.000Z'),
        },
      );

      expect(records).toEqual([
        objectContaining({
          userId: '123',
          submissionId: 'second-place-submission',
          placement: 2,
          rated: true,
          ratingOrder: 2,
        }),
        objectContaining({
          userId: '456',
          submissionId: 'winner-submission',
          placement: 1,
          rated: true,
          ratingOrder: 1,
        }),
      ]);
    });
  });

  describe('syncChallengeResultsForChallenge', () => {
    it('upserts built rows and deletes stale challenge rows', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          submissionId: 'submission-1',
          memberId: '123',
          submittedDate: new Date('2024-01-01T00:00:00.000Z'),
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
          updatedAt: new Date('2024-01-01T00:00:00.000Z'),
          status: 'COMPLETED_WITHOUT_WIN',
          isLatest: true,
          initialScore: 90,
          finalScore: 91,
          scorecardId: 'scorecard-1',
          minimumPassingScore: 75,
          reviewTypeName: 'Final Review',
          scorecardType: 'REVIEW',
        },
      ]);
      prismaMock.$executeRaw.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

      const result = await service.syncChallengeResultsForChallenge(
        challengeId,
        {
          placementWinners: [{ userId: 123, placement: 1 }],
          allowUnlimitedSubmissions: false,
          ratedChallenge: true,
          actor: 'autopilot',
          createdAt: new Date('2024-01-03T00:00:00.000Z'),
          updatedAt: new Date('2024-01-03T00:00:00.000Z'),
        },
      );

      expect(result).toEqual({
        rowsBuilt: 1,
        rowsUpserted: 1,
        staleRowsDeleted: 2,
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(2);
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.syncChallengeResults',
        objectContaining({
          details: objectContaining({
            rowsBuilt: 1,
            rowsUpserted: 1,
            staleRowsDeleted: 2,
          }),
        }),
      );
    });
  });

  describe('getTopCheckpointReviewScores', () => {
    const phaseId = 'phase-checkpoint-review';

    it('filters to checkpoint reviews that meet minimum passing score and beat min score', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        { memberId: '123', submissionId: 'submission-1', score: 92 },
      ]);

      const winners = await service.getTopCheckpointReviewScores(
        challengeId,
        phaseId,
        3,
      );

      expect(winners).toEqual([
        { memberId: '123', submissionId: 'submission-1', score: 92 },
      ]);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('GREATEST(');
      expect(sqlText).toContain('minimumPassingScore');
      expect(sqlText).toContain('minScore');
      expect(sqlText).toContain('> COALESCE(sc."minScore", 0)');
      expect(sqlText).toContain('"scorecard"');
    });
  });

  describe('getCheckpointPassedSubmissionIds', () => {
    const screeningScorecardId = 'scorecard-1';

    it('includes fallback logic for raw scores and minimum score thresholds', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'submission-1' }]);

      const result = await service.getCheckpointPassedSubmissionIds(
        challengeId,
        screeningScorecardId,
      );

      expect(result).toEqual(['submission-1']);
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('GREATEST(');
      expect(sqlText).toContain('r."initialScore"');
      expect(sqlText).toContain('sc."minScore"');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getCheckpointPassedSubmissionIds',
        objectContaining({
          details: objectContaining({
            screeningScorecardId,
            submissionCount: 1,
          }),
        }),
      );
    });
  });

  describe('getFailedScreeningSubmissionIds', () => {
    it('returns an empty set when scorecard list is empty', async () => {
      const result = await service.getFailedScreeningSubmissionIds(
        challengeId,
        [],
      );

      expect(result.size).toBe(0);
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(dbLoggerMock.logAction).not.toHaveBeenCalled();
    });

    it('filters completed reviews using both final and raw scores', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'submission-2' }]);

      const result = await service.getFailedScreeningSubmissionIds(
        challengeId,
        ['scorecard-1'],
      );

      expect(result).toEqual(new Set(['submission-2']));
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('GREATEST(');
      expect(sqlText).toContain('r."initialScore"');
      expect(sqlText).toContain('sc."minScore"');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getFailedScreeningSubmissionIds',
        objectContaining({
          details: objectContaining({
            screeningScorecardCount: 1,
            failedSubmissionCount: 1,
          }),
        }),
      );
    });

    it('returns failed submission ids when query succeeds', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { id: 'failed-1' },
        { id: 'failed-2' },
        { id: 'failed-1' },
      ]);

      const result = await service.getFailedScreeningSubmissionIds(
        challengeId,
        ['screening-1'],
      );

      expect(result).toEqual(new Set(['failed-1', 'failed-2']));
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getFailedScreeningSubmissionIds',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            failedSubmissionCount: 2,
          }),
        }),
      );
    });
  });

  describe('getMarathonMatchReviewReadiness', () => {
    const phaseId = 'phase-review';

    it('returns zero counts when challengeId or phaseId is missing', async () => {
      const result = await service.getMarathonMatchReviewReadiness(
        challengeId,
        '',
      );

      expect(result).toEqual({
        expectedSubmissionCount: 0,
        reviewedSubmissionCount: 0,
        completedSubmissionCount: 0,
        finalScoreSubmissionCount: 0,
      });
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(dbLoggerMock.logAction).not.toHaveBeenCalled();
    });

    it('returns latest-submission review readiness counts and logs success', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          expectedSubmissionCount: '3',
          reviewedSubmissionCount: '2',
          completedSubmissionCount: '1',
          finalScoreSubmissionCount: '2',
        },
      ]);

      const readiness = await service.getMarathonMatchReviewReadiness(
        challengeId,
        phaseId,
      );

      expect(readiness).toEqual({
        expectedSubmissionCount: 3,
        reviewedSubmissionCount: 2,
        completedSubmissionCount: 1,
        finalScoreSubmissionCount: 2,
      });
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('ROW_NUMBER() OVER');
      expect(sqlText).toContain('latest_submissions');
      expect(sqlText).toContain('completedSubmissionCount');
      expect(sqlText).toContain('submission_score_status');
      expect(sqlText).toContain('finalScoreSubmissionCount');
      expect(sqlText).toContain('IN PROGRESS');
      expect(sqlText).toContain("= 'FAILED'");
      expect(sqlText).toContain("testProgress')::numeric >= 1");

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getMarathonMatchReviewReadiness',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            phaseId,
            expectedSubmissionCount: 3,
            reviewedSubmissionCount: 2,
            completedSubmissionCount: 1,
            finalScoreSubmissionCount: 2,
          }),
        }),
      );
    });
  });

  describe('getAiFailedDecisionSubmissionIds', () => {
    it('returns empty set when no submission ids are provided', async () => {
      const result = await service.getAiFailedDecisionSubmissionIds(
        challengeId,
        [],
      );

      expect(result).toEqual(new Set());
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    });

    it('returns failed submission ids when ai decision status is FAILED or ERROR', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { submissionId: 'submission-1' },
        { submissionId: 'submission-2' },
      ]);

      const result = await service.getAiFailedDecisionSubmissionIds(
        challengeId,
        ['submission-1', 'submission-2', 'submission-3'],
      );

      expect(result).toEqual(new Set(['submission-1', 'submission-2']));
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('"aiReviewDecision"');
      expect(sqlText).toContain('"aiReviewConfig"');
      expect(sqlText).toContain("'FAILED', 'ERROR'");

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getAiFailedDecisionSubmissionIds',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            evaluatedSubmissionCount: 3,
            aiFailedSubmissionCount: 2,
          }),
        }),
      );
    });
  });

  describe('getLatestPassingReviewForPhase', () => {
    const phaseId = 'iterative-phase-1';

    it('returns the best completed review that meets the scorecard passing score', async () => {
      let capturedQuery: unknown;
      prismaMock.$queryRaw.mockImplementationOnce((query: unknown) => {
        capturedQuery = query;
        return Promise.resolve([
          {
            id: 'review-1',
            phaseId,
            resourceId: 'resource-1',
            submissionId: 'submission-1',
            scorecardId: 'scorecard-1',
            score: '92',
            status: 'COMPLETED',
            submitterMemberId: '4001',
            passingScore: '80',
          },
        ]);
      });

      const result = await service.getLatestPassingReviewForPhase(
        challengeId,
        phaseId,
      );

      expect(result).toEqual({
        id: 'review-1',
        phaseId,
        resourceId: 'resource-1',
        submissionId: 'submission-1',
        scorecardId: 'scorecard-1',
        score: '92',
        status: 'COMPLETED',
        submitterMemberId: '4001',
        passingScore: '80',
      });

      const rawQuery = capturedQuery as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('GREATEST');
      expect(sqlText).toContain('"minimumPassingScore"');
      expect(sqlText).toContain('"submittedDate" ASC');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getLatestPassingReviewForPhase',
        {
          challengeId,
          status: 'SUCCESS',
          source: 'ReviewService',
          details: {
            phaseId,
            found: true,
            reviewId: 'review-1',
            submissionId: 'submission-1',
            score: '92',
            passingScore: '80',
          },
        },
      );
    });

    it('returns null when no completed passing review exists', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([]);

      const result = await service.getLatestPassingReviewForPhase(
        challengeId,
        phaseId,
      );

      expect(result).toBeNull();
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getLatestPassingReviewForPhase',
        {
          challengeId,
          status: 'SUCCESS',
          source: 'ReviewService',
          details: {
            phaseId,
            found: false,
            reviewId: null,
            submissionId: null,
            score: null,
            passingScore: null,
          },
        },
      );
    });
  });

  describe('markSubmissionsAsAiFailedReview', () => {
    it('returns 0 when submission ids are missing', async () => {
      const result = await service.markSubmissionsAsAiFailedReview(
        challengeId,
        [],
      );

      expect(result).toBe(0);
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
    });

    it('updates submission status to AI_FAILED_REVIEW and logs success', async () => {
      prismaMock.$executeRaw.mockResolvedValueOnce(2);

      const result = await service.markSubmissionsAsAiFailedReview(
        challengeId,
        ['submission-1', 'submission-2'],
      );

      expect(result).toBe(2);
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);

      const rawQuery = prismaMock.$executeRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain("'AI_FAILED_REVIEW'");

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.markSubmissionsAsAiFailedReview',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            submissionCount: 2,
            updatedCount: 2,
          }),
        }),
      );
    });
  });

  describe('getPendingAiDecisionsEscalationsCount', () => {
    it('returns pending AI escalation count when query succeeds', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ count: '3' }]);

      const result =
        await service.getPendingAiDecisionsEscalationsCount(challengeId);

      expect(result).toBe(3);
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);

      const rawQuery = prismaMock.$queryRaw.mock.calls[0][0] as {
        strings?: TemplateStringsArray | string[];
      };
      const sqlText = Array.isArray(rawQuery?.strings)
        ? rawQuery.strings.join('')
        : '';

      expect(sqlText).toContain('"aiReviewDecisionEscalation"');
      expect(sqlText).toContain('"aiReviewDecision"');
      expect(sqlText).toContain('"submission"');
      expect(sqlText).toContain("'PENDING_APPROVAL'");

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getPendingAiDecisionsEscalationsCount',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            pendingAiDecisionsEscalations: 3,
          }),
        }),
      );
    });

    it('logs error and rethrows when query fails', async () => {
      prismaMock.$queryRaw.mockRejectedValueOnce(new Error('query failed'));

      await expect(
        service.getPendingAiDecisionsEscalationsCount(challengeId),
      ).rejects.toThrow('query failed');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.getPendingAiDecisionsEscalationsCount',
        objectContaining({
          status: 'ERROR',
          details: objectContaining({
            error: 'query failed',
          }),
        }),
      );
    });
  });

  describe('updatePendingReviewScorecards', () => {
    const phaseId = 'phase-1';
    const scorecardId = 'scorecard-123';

    it('returns 0 when phaseId or scorecardId is missing', async () => {
      const result = await service.updatePendingReviewScorecards(
        challengeId,
        '   ',
        scorecardId,
      );

      expect(result).toBe(0);
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(dbLoggerMock.logAction).not.toHaveBeenCalled();
    });

    it('updates pending reviews and logs success', async () => {
      prismaMock.$executeRaw.mockResolvedValueOnce(3);

      const result = await service.updatePendingReviewScorecards(
        challengeId,
        phaseId,
        scorecardId,
      );

      expect(result).toBe(3);
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.updatePendingReviewScorecards',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            phaseId,
            scorecardId,
            updatedCount: 3,
          }),
        }),
      );
    });

    it('logs error and rethrows when update fails', async () => {
      prismaMock.$executeRaw.mockRejectedValueOnce(
        new Error('database unavailable'),
      );

      await expect(
        service.updatePendingReviewScorecards(
          challengeId,
          phaseId,
          scorecardId,
        ),
      ).rejects.toThrow('database unavailable');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.updatePendingReviewScorecards',
        objectContaining({
          status: 'ERROR',
          details: objectContaining({
            phaseId,
            scorecardId,
            error: 'database unavailable',
          }),
        }),
      );
    });
  });

  describe('reassignPendingReviewsToResource', () => {
    const phaseId = 'phase-approval';
    const resourceId = 'resource-987';

    it('returns 0 when phaseId or resourceId is missing', async () => {
      const result = await service.reassignPendingReviewsToResource(
        '   ',
        resourceId,
        challengeId,
      );

      expect(result).toBe(0);
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(dbLoggerMock.logAction).not.toHaveBeenCalled();
    });

    it('updates pending reviews and logs success', async () => {
      prismaMock.$executeRaw.mockResolvedValueOnce(2);

      const result = await service.reassignPendingReviewsToResource(
        phaseId,
        resourceId,
        challengeId,
      );

      expect(result).toBe(2);
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.reassignPendingReviewsToResource',
        objectContaining({
          status: 'SUCCESS',
          details: objectContaining({
            phaseId,
            resourceId,
            reassignedCount: 2,
          }),
        }),
      );
    });

    it('logs error and rethrows when update fails', async () => {
      const error = new Error('update failed');
      prismaMock.$executeRaw.mockRejectedValueOnce(error);

      await expect(
        service.reassignPendingReviewsToResource(
          phaseId,
          resourceId,
          challengeId,
        ),
      ).rejects.toThrow('update failed');

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.reassignPendingReviewsToResource',
        objectContaining({
          status: 'ERROR',
          details: objectContaining({
            phaseId,
            resourceId,
            error: 'update failed',
          }),
        }),
      );
    });
  });

  describe('generateReviewSummaries', () => {
    const buildReviewSummationRow = (
      overrides: Partial<Record<string, unknown>> = {},
    ) => ({
      submissionId: 'submission-1',
      legacySubmissionId: 'legacy-1',
      memberId: '123456',
      submittedDate: '2024-10-21T10:00:00.000Z',
      aggregateScore: '70',
      scorecardId: 'scorecard-1',
      scorecardLegacyId: 'legacy-scorecard',
      isPassing: false,
      minimumPassingScore: '80',
      ...overrides,
    });

    const buildAggregationRow = (
      overrides: Partial<Record<string, unknown>> = {},
    ) => ({
      submissionId: 'submission-1',
      legacySubmissionId: 'legacy-1',
      memberId: '123456',
      submittedDate: '2024-10-21T10:00:00.000Z',
      finalScore: '95',
      scorecardId: 'scorecard-1',
      scorecardLegacyId: 'legacy-scorecard',
      minimumPassingScore: '80',
      reviewTypeName: 'Final Review',
      scorecardType: 'REVIEW',
      ...overrides,
    });

    it('rebuilds summaries when stored summations have no passing submissions but recomputed data does', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([buildReviewSummationRow()])
        .mockResolvedValueOnce([buildAggregationRow()]);

      const summaries = await service.generateReviewSummaries(challengeId);

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(2);

      expect(summaries).toEqual([
        {
          submissionId: 'submission-1',
          legacySubmissionId: 'legacy-1',
          memberId: '123456',
          submittedDate: new Date('2024-10-21T10:00:00.000Z'),
          aggregateScore: 95,
          scorecardId: 'scorecard-1',
          scorecardLegacyId: 'legacy-scorecard',
          passingScore: 80,
          isPassing: true,
        },
      ]);

      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.generateReviewSummaries',
        objectContaining({
          details: objectContaining({
            submissionCount: 1,
            passingCount: 1,
            rebuiltFromReviews: true,
          }),
        }),
      );
    });

    it('preserves stored final summations when passing-score repair is disabled', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        buildReviewSummationRow({
          aggregateScore: '24.03',
          isPassing: true,
          minimumPassingScore: '80',
        }),
      ]);

      const summaries = await service.generateReviewSummaries(challengeId, {
        preserveFinalSummations: true,
      });

      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(summaries).toEqual([
        {
          submissionId: 'submission-1',
          legacySubmissionId: 'legacy-1',
          memberId: '123456',
          submittedDate: new Date('2024-10-21T10:00:00.000Z'),
          aggregateScore: 24.03,
          scorecardId: 'scorecard-1',
          scorecardLegacyId: 'legacy-scorecard',
          passingScore: 80,
          isPassing: false,
        },
      ]);
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.generateReviewSummaries',
        objectContaining({
          details: objectContaining({
            submissionCount: 1,
            passingCount: 0,
            rebuiltFromReviews: false,
          }),
        }),
      );
    });

    it('uses minimum passing score when summations mark a submission as passing', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([
          buildReviewSummationRow({
            aggregateScore: '24.03',
            isPassing: true,
            minimumPassingScore: '80',
          }),
        ])
        .mockResolvedValueOnce([]);

      const summaries = await service.generateReviewSummaries(challengeId);

      expect(summaries).toEqual([
        {
          submissionId: 'submission-1',
          legacySubmissionId: 'legacy-1',
          memberId: '123456',
          submittedDate: new Date('2024-10-21T10:00:00.000Z'),
          aggregateScore: 24.03,
          scorecardId: 'scorecard-1',
          scorecardLegacyId: 'legacy-scorecard',
          passingScore: 80,
          isPassing: false,
        },
      ]);

      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(dbLoggerMock.logAction).toHaveBeenCalledWith(
        'review.generateReviewSummaries',
        objectContaining({
          details: objectContaining({
            submissionCount: 1,
            passingCount: 0,
            rebuiltFromReviews: false,
          }),
        }),
      );
    });
  });
});
