import type { ConfigService } from '@nestjs/config';
import { PrizeSetTypeEnum } from '@prisma/client';
import type { ChallengeApiService } from '../../challenge/challenge-api.service';
import type { IPhase } from '../../challenge/interfaces/challenge.interface';
import type { FinanceApiService } from '../../finance/finance-api.service';
import type { MemberApiService } from '../../member-api/member-api.service';
import { AutopilotOperator } from '../interfaces/autopilot.interface';
import type { ReviewApiService } from '../../review/review-api.service';
import type { ReviewService } from '../../review/review.service';
import type { SchedulerService } from './scheduler.service';
import type { PhaseReviewService } from './phase-review.service';
import type { ReviewAssignmentService } from './review-assignment.service';
import type { AutopilotDbLoggerService } from './autopilot-db-logger.service';
import type { First2FinishService } from './first2finish.service';
import { PhaseScheduleManager } from './phase-schedule-manager.service';

describe('PhaseScheduleManager', () => {
  let service: PhaseScheduleManager;
  let schedulerService: {
    setPhaseChainCallback: jest.Mock;
    evaluateManualPhaseCompletion: jest.Mock;
    reconcileClosedSubmission: jest.Mock;
    advancePhase: jest.Mock;
    buildJobId: jest.Mock;
    getScheduledTransition: jest.Mock;
    schedulePhaseTransition: jest.Mock;
    cancelScheduledTransition: jest.Mock;
  };
  let challengeApiService: {
    getChallengeById: jest.Mock;
    getPhaseDetails: jest.Mock;
  };
  let phaseReviewService: {
    handlePhaseOpenedForChallenge: jest.Mock;
  };
  let reviewAssignmentService: {
    clearPolling: jest.Mock;
  };
  let reviewApiService: {
    createReviewOpportunity: jest.Mock;
    getReviewOpportunitiesByChallengeId: jest.Mock;
  };
  let reviewService: {
    getPendingReviewCount: jest.Mock;
    getCompletedReviewCountForPhase: jest.Mock;
    getMarathonMatchReviewReadiness: jest.Mock;
    updatePendingReviewScorecards: jest.Mock;
    getInProgressAiWorkflowRunCount: jest.Mock;
    isInstantReviewEnabledForChallenge: jest.Mock;
  };
  let dbLogger: {
    logAction: jest.Mock;
  };
  let financeApiService: {
    generateChallengePayments: jest.Mock;
  };
  let memberApiService: {
    syncChallengePoints: jest.Mock;
  };
  let first2FinishService: {
    handleIterativePhaseOpened: jest.Mock;
    handleSubmissionByChallengeId: jest.Mock;
  };

  beforeEach(() => {
    schedulerService = {
      setPhaseChainCallback: jest.fn(),
      evaluateManualPhaseCompletion: jest.fn().mockResolvedValue(undefined),
      reconcileClosedSubmission: jest.fn().mockResolvedValue(false),
      advancePhase: jest.fn().mockResolvedValue(undefined),
      buildJobId: jest.fn(
        (challengeId: string, phaseId: string) => `${challengeId}|${phaseId}`,
      ),
      getScheduledTransition: jest.fn().mockReturnValue(undefined),
      schedulePhaseTransition: jest.fn().mockResolvedValue('job-id'),
      cancelScheduledTransition: jest.fn().mockResolvedValue(true),
    };

    challengeApiService = {
      getChallengeById: jest.fn(),
      getPhaseDetails: jest.fn(),
    };

    phaseReviewService = {
      handlePhaseOpenedForChallenge: jest.fn().mockResolvedValue(undefined),
    };

    reviewAssignmentService = {
      clearPolling: jest.fn().mockResolvedValue(undefined),
    };

    reviewApiService = {
      createReviewOpportunity: jest.fn().mockResolvedValue({ id: 'opp-1' }),
      getReviewOpportunitiesByChallengeId: jest.fn().mockResolvedValue([]),
    };

    reviewService = {
      getPendingReviewCount: jest.fn().mockResolvedValue(1),
      getCompletedReviewCountForPhase: jest.fn().mockResolvedValue(0),
      getMarathonMatchReviewReadiness: jest.fn().mockResolvedValue({
        expectedSubmissionCount: 0,
        reviewedSubmissionCount: 0,
        completedSubmissionCount: 0,
        finalScoreSubmissionCount: 0,
      }),
      updatePendingReviewScorecards: jest.fn().mockResolvedValue(0),
      getInProgressAiWorkflowRunCount: jest.fn().mockResolvedValue(0),
      isInstantReviewEnabledForChallenge: jest.fn().mockResolvedValue(true),
    };

    dbLogger = {
      logAction: jest.fn().mockResolvedValue(undefined),
    };

    financeApiService = {
      generateChallengePayments: jest.fn().mockResolvedValue(true),
    };

    memberApiService = {
      syncChallengePoints: jest.fn().mockResolvedValue(true),
    };

    first2FinishService = {
      handleIterativePhaseOpened: jest.fn().mockResolvedValue(undefined),
      handleSubmissionByChallengeId: jest.fn().mockResolvedValue(undefined),
    };

    service = new PhaseScheduleManager(
      schedulerService as unknown as SchedulerService,
      challengeApiService as unknown as ChallengeApiService,
      phaseReviewService as unknown as PhaseReviewService,
      reviewAssignmentService as unknown as ReviewAssignmentService,
      reviewService as unknown as ReviewService,
      reviewApiService as unknown as ReviewApiService,
      {
        get: jest.fn().mockReturnValue(undefined),
      } as unknown as ConfigService,
      dbLogger as unknown as AutopilotDbLoggerService,
      financeApiService as unknown as FinanceApiService,
      first2FinishService as unknown as First2FinishService,
      memberApiService as unknown as MemberApiService,
    );
  });

  it('keeps the future retry created while processing an END event', async () => {
    const message = {
      challengeId: 'challenge-1',
      phaseId: 'phase-1',
      projectId: 1,
      phaseTypeName: 'Review',
      state: 'END' as const,
      operator: AutopilotOperator.SYSTEM_SCHEDULER,
      projectStatus: 'ACTIVE',
      date: new Date().toISOString(),
    };
    schedulerService.advancePhase.mockImplementation(async () => {
      schedulerService.getScheduledTransition.mockReturnValue({
        ...message,
        retryForDate: message.date,
        date: new Date(Date.now() + 3600000).toISOString(),
      });
    });
    await service.handlePhaseTransition(message);
    expect(schedulerService.advancePhase).toHaveBeenCalledWith(message);
    expect(schedulerService.cancelScheduledTransition).not.toHaveBeenCalled();

    // The challenge-update replay in the same sync also sees the original timeline.
    await service.reschedulePhaseTransition(message.challengeId, message);
    expect(schedulerService.schedulePhaseTransition).not.toHaveBeenCalled();
    expect(schedulerService.cancelScheduledTransition).not.toHaveBeenCalled();
    await service.reschedulePhaseTransition(message.challengeId, {
      ...message,
      date: new Date(Date.now() + 1800000).toISOString(),
    });
    expect(schedulerService.cancelScheduledTransition).toHaveBeenCalledTimes(1);
    expect(schedulerService.schedulePhaseTransition).toHaveBeenCalledTimes(1);
  });

  it('recovers an empty challenge before attempting review closure or scheduling', async () => {
    const challenge = { id: 'challenge-1', status: 'ACTIVE', phases: [] };
    challengeApiService.getChallengeById
      .mockResolvedValueOnce(challenge)
      .mockResolvedValue({
        ...challenge,
        status: 'CANCELLED_ZERO_SUBMISSIONS',
      });
    schedulerService.reconcileClosedSubmission.mockResolvedValue(true);

    await service.handleChallengeUpdate({
      id: challenge.id,
      projectId: 1000,
      status: 'ACTIVE',
      operator: AutopilotOperator.SYSTEM_RECOVERY,
    });

    expect(schedulerService.reconcileClosedSubmission).toHaveBeenCalledWith(
      challenge,
    );
    expect(challengeApiService.getChallengeById).toHaveBeenCalledTimes(2);
    expect(schedulerService.schedulePhaseTransition).not.toHaveBeenCalled();
    expect(
      reviewService.getCompletedReviewCountForPhase,
    ).not.toHaveBeenCalled();
  });

  it('does not schedule successor phases when empty-challenge recovery fails', async () => {
    challengeApiService.getChallengeById.mockResolvedValue({
      id: 'challenge-1',
      status: 'ACTIVE',
      phases: [],
    });
    schedulerService.reconcileClosedSubmission.mockRejectedValue(
      new Error('Review database unavailable'),
    );

    await service.handleChallengeUpdate({
      id: 'challenge-1',
      projectId: 1000,
      status: 'ACTIVE',
      operator: AutopilotOperator.SYSTEM_RECOVERY,
    });

    expect(schedulerService.schedulePhaseTransition).not.toHaveBeenCalled();
    expect(
      reviewService.getCompletedReviewCountForPhase,
    ).not.toHaveBeenCalled();
  });

  it('triggers finance generation once when challenge transitions to COMPLETED', async () => {
    challengeApiService.getChallengeById.mockResolvedValue({
      id: 'challenge-1',
      status: 'COMPLETED',
      phases: [],
    });

    const message = {
      id: 'challenge-1',
      operator: AutopilotOperator.SYSTEM,
      projectId: 1000,
      status: 'COMPLETED',
    };

    await service.handleChallengeUpdate(message);
    await service.handleChallengeUpdate(message);

    expect(financeApiService.generateChallengePayments).toHaveBeenCalledTimes(
      1,
    );
    expect(financeApiService.generateChallengePayments).toHaveBeenCalledWith(
      'challenge-1',
    );
  });

  it('syncs challenge points once when a point-prize challenge transitions to COMPLETED', async () => {
    const message = {
      id: 'challenge-points-1',
      operator: AutopilotOperator.SYSTEM,
      projectId: 1000,
      status: 'COMPLETED',
    };

    challengeApiService.getChallengeById.mockResolvedValue({
      id: message.id,
      name: 'AI Points Challenge',
      status: 'COMPLETED',
      phases: [],
      prizeSets: [
        {
          type: PrizeSetTypeEnum.PLACEMENT,
          prizes: [
            { type: 'POINT', value: 500 },
            { type: 'POINT', value: 250 },
          ],
        },
      ],
      winners: [
        { userId: 101, placement: 1, type: PrizeSetTypeEnum.PLACEMENT },
        { userId: 102, placement: 2, type: PrizeSetTypeEnum.PLACEMENT },
      ],
    });

    await service.handleChallengeUpdate(message);
    await service.handleChallengeUpdate(message);

    expect(memberApiService.syncChallengePoints).toHaveBeenCalledTimes(1);
    expect(memberApiService.syncChallengePoints).toHaveBeenCalledWith(
      message.id,
      'AI Points Challenge',
      [
        { userId: 101, placement: 1, points: 500 },
        { userId: 102, placement: 2, points: 250 },
      ],
    );
  });

  it('delegates manual Marathon Match review phase opens from challenge-api updates', async () => {
    const reviewPhase = {
      id: 'review-phase-instance',
      phaseId: 'review-phase',
      name: 'Review',
      description: null,
      isOpen: true,
      duration: 86400,
      scheduledStartDate: '2026-04-30T00:00:00.000Z',
      scheduledEndDate: '2026-05-01T00:00:00.000Z',
      actualStartDate: '2026-04-30T01:00:00.000Z',
      actualEndDate: null,
      predecessor: 'submission-phase',
      constraints: [],
    };
    const challenge = {
      id: 'challenge-mm',
      status: 'ACTIVE',
      projectId: 1003,
      type: 'Marathon Match',
      phases: [reviewPhase],
      reviewers: [
        {
          id: 'reviewer-config-1',
          isMemberReview: true,
          memberReviewerCount: 1,
          phaseId: reviewPhase.phaseId,
          scorecardId: 'member-review-scorecard',
        },
      ],
      prizeSets: [],
    };

    challengeApiService.getChallengeById.mockResolvedValue(challenge);
    jest
      .spyOn(
        service as unknown as {
          createReviewOpportunitiesForChallenge: () => Promise<void>;
        },
        'createReviewOpportunitiesForChallenge',
      )
      .mockResolvedValue(undefined);

    await service.handleChallengeUpdate({
      id: 'challenge-mm',
      operator: AutopilotOperator.ADMIN,
      projectId: 1003,
      status: 'ACTIVE',
    });

    expect(
      phaseReviewService.handlePhaseOpenedForChallenge,
    ).toHaveBeenCalledWith(challenge, reviewPhase.id);
    expect(reviewService.updatePendingReviewScorecards).not.toHaveBeenCalled();
  });

  it('preserves a deferred review throughout a scheduled challenge-update replay', async () => {
    const scheduledEndDate = new Date(Date.now() - 60000).toISOString();
    const phase = {
      id: 'review',
      name: 'Review',
      isOpen: true,
      scheduledEndDate,
    };
    const challenge = {
      id: 'challenge',
      projectId: 1,
      status: 'ACTIVE',
      phases: [phase],
      reviewers: [],
    };
    challengeApiService.getChallengeById.mockResolvedValue(challenge);
    schedulerService.getScheduledTransition.mockReturnValue({
      state: 'END',
      retryForDate: scheduledEndDate,
      date: new Date(Date.now() + 3600000).toISOString(),
    });
    await service.handleChallengeUpdate({
      ...challenge,
      operator: AutopilotOperator.SYSTEM_SYNC,
    });
    expect(reviewService.getPendingReviewCount).not.toHaveBeenCalled();
    expect(schedulerService.cancelScheduledTransition).not.toHaveBeenCalled();
    expect(schedulerService.schedulePhaseTransition).not.toHaveBeenCalled();
    expect(schedulerService.advancePhase).not.toHaveBeenCalled();
  });

  it.each(['Review', 'Checkpoint Review'])(
    'closes completed %s work during reconciliation even with Appeals already open',
    async (name) => {
      const reviewPhase = {
        id: 'review-instance',
        phaseId: 'review-template',
        name,
        isOpen: true,
        actualStartDate: '2026-09-11T05:30:00.000Z',
        actualEndDate: null,
        scheduledStartDate: '2026-09-11T05:30:00.000Z',
        scheduledEndDate: '2026-09-13T05:30:00.000Z',
      };
      const challenge = {
        id: 'challenge-review-ready',
        status: 'ACTIVE',
        projectId: 1003,
        type: 'Challenge',
        phases: [
          reviewPhase,
          { ...reviewPhase, id: 'appeals-instance', name: 'Appeals' },
        ],
        reviewers: [],
        prizeSets: [],
      };
      challengeApiService.getChallengeById
        .mockResolvedValueOnce(challenge)
        .mockResolvedValue({ ...challenge, phases: [] });
      reviewService.getPendingReviewCount.mockResolvedValue(0);
      reviewService.getCompletedReviewCountForPhase.mockResolvedValue(2);

      await service.handleChallengeUpdate({
        id: challenge.id,
        operator: AutopilotOperator.SYSTEM_SYNC,
        projectId: challenge.projectId,
        status: 'ACTIVE',
      });

      expect(schedulerService.advancePhase).toHaveBeenCalledTimes(1);
      expect(schedulerService.advancePhase).toHaveBeenCalledWith({
        challengeId: challenge.id,
        phaseId: reviewPhase.id,
        phaseTypeName: name,
        projectId: challenge.projectId,
        projectStatus: 'ACTIVE',
        operator: AutopilotOperator.SYSTEM_SYNC,
        state: 'END',
      });
      expect(
        phaseReviewService.handlePhaseOpenedForChallenge,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['pending reviews', 'Review', 1, 2],
    ['no completed reviews', 'Review', 0, 0],
    ['an iterative phase', 'Iterative Review', 0, 2],
  ])(
    'does not reconcile closure with %s',
    async (_reason, name, pending, completed) => {
      const challenge = {
        id: 'challenge-not-ready',
        status: 'ACTIVE',
        type: 'Challenge',
        projectId: 1003,
        phases: [
          {
            id: 'review-instance',
            phaseId: 'review-template',
            name,
            isOpen: true,
            scheduledStartDate: new Date().toISOString(),
            scheduledEndDate: new Date(Date.now() + 3600000).toISOString(),
          },
        ],
        reviewers: [],
        prizeSets: [],
      };
      challengeApiService.getChallengeById.mockResolvedValue(challenge);
      reviewService.getPendingReviewCount.mockResolvedValue(pending);
      reviewService.getCompletedReviewCountForPhase.mockResolvedValue(
        completed,
      );

      await service.handleChallengeUpdate({
        id: challenge.id,
        operator: AutopilotOperator.SYSTEM_SYNC,
        projectId: challenge.projectId,
        status: 'ACTIVE',
      });

      expect(schedulerService.advancePhase).not.toHaveBeenCalled();
    },
  );

  it('closes ready Marathon Match review phases during active challenge reconciliation', async () => {
    const openReviewPhase = {
      id: 'review-phase-instance',
      phaseId: 'review-phase',
      name: 'Review',
      description: null,
      isOpen: true,
      duration: 86400,
      scheduledStartDate: '2026-04-30T00:00:00.000Z',
      scheduledEndDate: '2026-05-01T00:00:00.000Z',
      actualStartDate: '2026-04-30T01:00:00.000Z',
      actualEndDate: null,
      predecessor: 'submission-phase',
      constraints: [],
    };
    const closedReviewPhase = {
      ...openReviewPhase,
      isOpen: false,
      actualEndDate: '2026-04-30T02:00:00.000Z',
    };
    const challenge = {
      id: 'challenge-mm-ready',
      status: 'ACTIVE',
      projectId: 1003,
      type: 'Marathon Match',
      phases: [openReviewPhase],
      reviewers: [],
      prizeSets: [],
    };

    challengeApiService.getChallengeById
      .mockResolvedValueOnce(challenge)
      .mockResolvedValueOnce({
        ...challenge,
        phases: [closedReviewPhase],
      });
    reviewService.getMarathonMatchReviewReadiness.mockResolvedValueOnce({
      expectedSubmissionCount: 4,
      reviewedSubmissionCount: 4,
      completedSubmissionCount: 2,
      finalScoreSubmissionCount: 4,
    });

    await service.handleChallengeUpdate({
      id: 'challenge-mm-ready',
      operator: AutopilotOperator.SYSTEM_SYNC,
      projectId: 1003,
      status: 'ACTIVE',
    });

    expect(reviewService.getMarathonMatchReviewReadiness).toHaveBeenCalledWith(
      'challenge-mm-ready',
      openReviewPhase.id,
    );
    expect(schedulerService.advancePhase).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: 'challenge-mm-ready',
        phaseId: openReviewPhase.id,
        phaseTypeName: openReviewPhase.name,
        projectId: 1003,
        projectStatus: 'ACTIVE',
        operator: AutopilotOperator.SYSTEM_SYNC,
        state: 'END',
        skipReviewCompletionCheck: true,
      }),
    );
    expect(
      phaseReviewService.handlePhaseOpenedForChallenge,
    ).not.toHaveBeenCalled();
  });

  it('replays iterative assignment for already-open Iterative Review phases', async () => {
    const iterativePhase = {
      id: 'iterative-phase-instance',
      phaseId: 'iterative-review-phase',
      name: 'Iterative Review',
      description: null,
      isOpen: true,
      duration: 86400,
      scheduledStartDate: '2026-04-30T00:00:00.000Z',
      scheduledEndDate: '2026-05-01T00:00:00.000Z',
      actualStartDate: '2026-04-30T01:00:00.000Z',
      actualEndDate: null,
      predecessor: 'submission-phase',
      constraints: [],
    };
    const challenge = {
      id: 'challenge-topgear',
      status: 'ACTIVE',
      projectId: 1004,
      type: 'Topgear Task',
      phases: [iterativePhase],
      reviewers: [],
      prizeSets: [],
    };

    challengeApiService.getChallengeById.mockResolvedValue(challenge);
    jest
      .spyOn(
        service as unknown as {
          createReviewOpportunitiesForChallenge: () => Promise<void>;
        },
        'createReviewOpportunitiesForChallenge',
      )
      .mockResolvedValue(undefined);

    await service.handleChallengeUpdate({
      id: 'challenge-topgear',
      operator: AutopilotOperator.SYSTEM_RECOVERY,
      projectId: 1004,
      status: 'ACTIVE',
    });

    expect(
      phaseReviewService.handlePhaseOpenedForChallenge.mock.calls,
    ).toContainEqual([challenge, iterativePhase.id]);
    expect(
      first2FinishService.handleIterativePhaseOpened.mock.calls,
    ).toContainEqual([challenge.id, iterativePhase.id]);
    expect(
      first2FinishService.handleSubmissionByChallengeId.mock.calls,
    ).toHaveLength(0);
  });

  it('does not trigger finance generation for non-payable non-active statuses', async () => {
    challengeApiService.getChallengeById.mockResolvedValue({
      id: 'challenge-2',
      status: 'CANCELLED_ZERO_SUBMISSIONS',
      phases: [],
    });

    await service.handleChallengeUpdate({
      id: 'challenge-2',
      operator: AutopilotOperator.SYSTEM,
      projectId: 1001,
      status: 'CANCELLED_ZERO_SUBMISSIONS',
    });

    expect(financeApiService.generateChallengePayments).not.toHaveBeenCalled();
  });

  it('triggers finance generation when an ACTIVE challenge becomes COMPLETED after immediate phase closures', async () => {
    challengeApiService.getChallengeById
      .mockResolvedValueOnce({
        id: 'challenge-3',
        status: 'ACTIVE',
        phases: [],
      })
      .mockResolvedValueOnce({
        id: 'challenge-3',
        status: 'COMPLETED',
        phases: [],
      });

    jest
      .spyOn(
        service as unknown as {
          createReviewOpportunitiesForChallenge: () => Promise<void>;
        },
        'createReviewOpportunitiesForChallenge',
      )
      .mockResolvedValue(undefined);

    jest
      .spyOn(
        service as unknown as {
          processPastDueOpenPhases: () => Promise<number>;
        },
        'processPastDueOpenPhases',
      )
      .mockResolvedValue(1);

    await service.handleChallengeUpdate({
      id: 'challenge-3',
      operator: AutopilotOperator.SYSTEM,
      projectId: 1002,
      status: 'ACTIVE',
    });

    expect(financeApiService.generateChallengePayments).toHaveBeenCalledTimes(
      1,
    );
    expect(financeApiService.generateChallengePayments).toHaveBeenCalledWith(
      'challenge-3',
    );
  });

  it('processes unchanged open review phases only once during manual phase detection', async () => {
    const reviewPhase = {
      id: 'phase-review-1',
      phaseId: 'template-review-1',
      name: 'Review',
      isOpen: true,
      actualStartDate: '2026-03-26T10:17:54.388Z',
      scheduledStartDate: '2026-03-26T10:17:54.388Z',
      actualEndDate: null,
      scheduledEndDate: '2026-03-28T10:17:54.388Z',
    };

    challengeApiService.getChallengeById.mockResolvedValue({
      id: 'challenge-manual-open-dedupe',
      status: 'ACTIVE',
      phases: [reviewPhase],
      reviewers: [],
    });

    jest
      .spyOn(
        service as unknown as {
          createReviewOpportunitiesForChallenge: () => Promise<void>;
        },
        'createReviewOpportunitiesForChallenge',
      )
      .mockResolvedValue(undefined);

    jest
      .spyOn(
        service as unknown as {
          processPastDueOpenPhases: () => Promise<number>;
        },
        'processPastDueOpenPhases',
      )
      .mockResolvedValue(0);

    jest
      .spyOn(
        service as unknown as {
          scheduleRelevantPhases: () => Promise<void>;
        },
        'scheduleRelevantPhases',
      )
      .mockResolvedValue(undefined);

    jest
      .spyOn(
        service as unknown as {
          resolveScorecardIdForOpenPhase: () => string | null;
        },
        'resolveScorecardIdForOpenPhase',
      )
      .mockReturnValue(null);

    const updateMessage = {
      id: 'challenge-manual-open-dedupe',
      operator: AutopilotOperator.SYSTEM,
      projectId: 1003,
      status: 'ACTIVE',
    };

    await service.handleChallengeUpdate(updateMessage);
    await service.handleChallengeUpdate(updateMessage);

    expect(
      phaseReviewService.handlePhaseOpenedForChallenge,
    ).toHaveBeenCalledTimes(1);
    expect(
      phaseReviewService.handlePhaseOpenedForChallenge,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge-manual-open-dedupe' }),
      'phase-review-1',
    );
  });

  it('infers iterative review opportunities from the reviewer phase when reviewer type is missing', async () => {
    await (
      service as unknown as {
        createReviewOpportunitiesForChallenge: (
          challenge: unknown,
        ) => Promise<void>;
      }
    ).createReviewOpportunitiesForChallenge({
      id: 'challenge-iterative',
      status: 'ACTIVE',
      phases: [
        {
          id: 'phase-1',
          phaseId: 'iterative-review-phase',
          name: 'Iterative Review',
          duration: 86400,
          scheduledStartDate: '2026-04-02T00:00:00.000Z',
          actualStartDate: null,
        },
      ],
      prizeSets: [],
      reviewers: [
        {
          id: 'reviewer-1',
          isMemberReview: true,
          memberReviewerCount: 1,
          phaseId: 'iterative-review-phase',
          fixedAmount: 25,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          shouldOpenOpportunity: true,
        },
      ],
    });

    expect(reviewApiService.createReviewOpportunity).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: 'challenge-iterative',
        type: 'ITERATIVE_REVIEW',
      }),
    );
  });

  it('opens chained Appeals through the scheduler and schedules closure at the refreshed deadline', async () => {
    const appeals: IPhase = {
      id: 'appeals-instance',
      phaseId: 'appeals-template',
      predecessor: 'review-template',
      duration: 86400,
      description: null,
      actualStartDate: null,
      actualEndDate: null,
      constraints: [],
      name: 'Appeals',
      isOpen: false,
      scheduledStartDate: '2026-05-01T00:00:00.000Z',
      scheduledEndDate: '2026-05-02T00:00:00.000Z',
    };
    const deadline = '2026-05-02T01:00:00.000Z';
    challengeApiService.getPhaseDetails.mockResolvedValue({
      ...appeals,
      isOpen: true,
      scheduledEndDate: deadline,
    });

    await service['openPhaseAndSchedule'](
      'challenge-1',
      1001,
      'ACTIVE',
      appeals,
    );

    expect(schedulerService.advancePhase).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: 'challenge-1',
        phaseId: appeals.id,
        state: 'START',
      }),
    );
    expect(schedulerService.schedulePhaseTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        phaseId: appeals.id,
        state: 'END',
        date: deadline,
      }),
    );
  });

  it('opens AI Screening phases via SchedulerService advancePhase during phase chain to preserve AI phase open semantics', async () => {
    const aiPhase = {
      id: 'ai-screening-phase',
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: false,
      scheduledStartDate: '2026-05-01T00:00:00.000Z',
      scheduledEndDate: '2026-05-02T00:00:00.000Z',
    };

    challengeApiService.getPhaseDetails.mockResolvedValueOnce({
      ...aiPhase,
      isOpen: true,
    });
    challengeApiService.getChallengeById.mockResolvedValueOnce({
      id: 'challenge-ai',
      reviewers: [],
    });
    reviewService.getInProgressAiWorkflowRunCount.mockResolvedValueOnce(1);

    await (
      service as unknown as {
        openPhaseAndSchedule: (
          challengeId: string,
          projectId: number,
          projectStatus: string,
          phase: unknown,
        ) => Promise<boolean>;
      }
    ).openPhaseAndSchedule('challenge-ai', 1001, 'ACTIVE', aiPhase);

    expect(schedulerService.advancePhase).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: 'challenge-ai',
        phaseId: aiPhase.id,
        phaseTypeName: aiPhase.name,
        state: 'START',
        operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
        projectStatus: 'ACTIVE',
      }),
    );
    expect(challengeApiService.getChallengeById).toHaveBeenCalledWith(
      'challenge-ai',
    );
    expect(schedulerService.schedulePhaseTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: 'challenge-ai',
        phaseId: aiPhase.id,
        state: 'END',
      }),
    );
  });

  it('preserves AI Screening open phase when instantReview is disabled and skips workflow auto-close', async () => {
    const aiPhase = {
      id: 'ai-screening-phase-disabled',
      phaseId: 'ai-screening-template-disabled',
      name: 'AI Screening',
      isOpen: false,
      scheduledStartDate: '2026-05-01T00:00:00.000Z',
      scheduledEndDate: '2026-05-02T00:00:00.000Z',
    };

    challengeApiService.getPhaseDetails.mockResolvedValueOnce({
      ...aiPhase,
      isOpen: true,
    });
    challengeApiService.getChallengeById.mockResolvedValueOnce({
      id: 'challenge-ai-disabled',
      reviewers: [],
    });
    reviewService.isInstantReviewEnabledForChallenge.mockResolvedValueOnce(
      false,
    );

    const opened = await (
      service as unknown as {
        openPhaseAndSchedule: (
          challengeId: string,
          projectId: number,
          projectStatus: string,
          phase: unknown,
        ) => Promise<boolean>;
      }
    ).openPhaseAndSchedule('challenge-ai-disabled', 1002, 'ACTIVE', aiPhase);

    expect(opened).toBe(true);
    expect(
      reviewService.isInstantReviewEnabledForChallenge,
    ).toHaveBeenCalledWith('challenge-ai-disabled');
    expect(
      reviewService.getInProgressAiWorkflowRunCount,
    ).not.toHaveBeenCalled();
    expect(schedulerService.advancePhase).toHaveBeenCalledTimes(1);
    expect(schedulerService.advancePhase).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'START' }),
    );
    expect(schedulerService.advancePhase).not.toHaveBeenCalledWith(
      expect.objectContaining({ state: 'END' }),
    );
    expect(schedulerService.schedulePhaseTransition).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'END' }),
    );
  });
});
