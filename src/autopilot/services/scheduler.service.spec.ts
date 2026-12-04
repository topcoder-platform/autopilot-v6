jest.mock('../../kafka/kafka.service', () => ({
  KafkaService: jest.fn().mockImplementation(() => ({
    produce: jest.fn(),
  })),
}));

import { ChallengeStatusEnum } from '@prisma/client';
import { SchedulerService } from './scheduler.service';
import { KafkaService } from '../../kafka/kafka.service';
import { ChallengeApiService } from '../../challenge/challenge-api.service';
import { PhaseReviewService } from './phase-review.service';
import { ReviewAssignmentService } from './review-assignment.service';
import { ChallengeCompletionService } from './challenge-completion.service';
import { ReviewService } from '../../review/review.service';
import { ResourcesService } from '../../resources/resources.service';
import { PhaseChangeNotificationService } from './phase-change-notification.service';
import { ConfigService } from '@nestjs/config';
import type {
  IChallenge,
  IPhase,
} from '../../challenge/interfaces/challenge.interface';
import {
  AutopilotOperator,
  PhaseTransitionPayload,
} from '../interfaces/autopilot.interface';
import { FinanceApiService } from '../../finance/finance-api.service';
import { First2FinishService } from './first2finish.service';
import { ITERATIVE_REVIEW_PHASE_NAME } from '../constants/review.constants';

type MockedMethod<T extends (...args: any[]) => any> = jest.Mock<
  ReturnType<T>,
  Parameters<OmitThisParameter<T>>
>;

const createMockMethod = <T extends (...args: any[]) => any>() =>
  jest.fn<ReturnType<T>, Parameters<OmitThisParameter<T>>>();

type ChallengeApiServiceMock = {
  getPhaseDetails: MockedMethod<ChallengeApiService['getPhaseDetails']>;
  advancePhase: MockedMethod<ChallengeApiService['advancePhase']>;
  getChallengePhases: MockedMethod<ChallengeApiService['getChallengePhases']>;
  getChallengeById: MockedMethod<ChallengeApiService['getChallengeById']>;
  cancelChallenge: MockedMethod<ChallengeApiService['cancelChallenge']>;
  createPostMortemPhase: MockedMethod<
    ChallengeApiService['createPostMortemPhase']
  >;
};

type ReviewServiceMock = {
  getPendingReviewCount: MockedMethod<ReviewService['getPendingReviewCount']>;
  getMarathonMatchReviewReadiness: MockedMethod<
    ReviewService['getMarathonMatchReviewReadiness']
  >;
  getPendingAppealCount: MockedMethod<ReviewService['getPendingAppealCount']>;
  getPendingAiDecisionsEscalationsCount: MockedMethod<
    ReviewService['getPendingAiDecisionsEscalationsCount']
  >;
  getTotalAppealCount: MockedMethod<ReviewService['getTotalAppealCount']>;
  getActiveContestSubmissions: MockedMethod<
    ReviewService['getActiveContestSubmissions']
  >;
  isAiGatingAwaitingPass: MockedMethod<ReviewService['isAiGatingAwaitingPass']>;
  getContestSubmissionsForLatestSelection: MockedMethod<
    ReviewService['getContestSubmissionsForLatestSelection']
  >;
  isInstantReviewEnabledForChallenge: MockedMethod<
    ReviewService['isInstantReviewEnabledForChallenge']
  >;
  getFailedScreeningSubmissionIds: MockedMethod<
    ReviewService['getFailedScreeningSubmissionIds']
  >;
  getPassedScreeningSubmissionIds: MockedMethod<
    ReviewService['getPassedScreeningSubmissionIds']
  >;
  getCompletedReviewCountForPhase: MockedMethod<
    ReviewService['getCompletedReviewCountForPhase']
  >;
  getInProgressAiWorkflowRunCount: MockedMethod<
    ReviewService['getInProgressAiWorkflowRunCount']
  >;
};

type KafkaServiceMock = {
  produce: MockedMethod<KafkaService['produce']>;
};

type SchedulerTestInternals = {
  createPostMortemPendingReviews(
    challengeId: string,
    phaseId: string,
  ): Promise<void>;
  handlePostMortemPhaseClosed(data: PhaseTransitionPayload): Promise<void>;
  handleSubmissionPhaseClosed(data: PhaseTransitionPayload): Promise<boolean>;
  verifyReviewerCoverage(
    challengeId: string,
    phaseId: string,
    phaseName: string,
    useMemberConfigs: boolean,
  ): Promise<{ satisfied: boolean; expected: number; actual: number }>;
};

const createPayload = (
  overrides: Partial<PhaseTransitionPayload> = {},
): PhaseTransitionPayload => ({
  projectId: 123,
  challengeId: 'challenge-1',
  phaseId: 'phase-1',
  phaseTypeName: 'Review',
  state: 'END',
  operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
  projectStatus: 'ACTIVE',
  ...overrides,
});

const createPhase = (overrides: Partial<IPhase> = {}): IPhase => {
  const now = new Date();
  const oneHourLater = new Date(now.getTime() + 60 * 60 * 1000);

  return {
    id: 'phase-1',
    phaseId: 'phase-1',
    name: 'Review',
    description: null,
    isOpen: true,
    duration: 3600,
    scheduledStartDate: now.toISOString(),
    scheduledEndDate: oneHourLater.toISOString(),
    actualStartDate: null,
    actualEndDate: null,
    predecessor: null,
    constraints: [],
    ...overrides,
  };
};

describe('SchedulerService (review phase deferral)', () => {
  let scheduler: SchedulerService;
  let kafkaService: KafkaServiceMock;
  let challengeApiService: ChallengeApiServiceMock;
  let phaseReviewService: jest.Mocked<PhaseReviewService>;
  let reviewAssignmentService: jest.Mocked<ReviewAssignmentService>;
  let challengeCompletionService: jest.Mocked<ChallengeCompletionService>;
  let financeApiService: jest.Mocked<FinanceApiService>;
  let reviewService: ReviewServiceMock;
  let resourcesService: jest.Mocked<ResourcesService>;
  let phaseChangeNotificationService: jest.Mocked<PhaseChangeNotificationService>;
  let configService: jest.Mocked<ConfigService>;
  let first2FinishService: jest.Mocked<First2FinishService>;

  beforeEach(() => {
    kafkaService = {
      produce: createMockMethod<KafkaService['produce']>(),
    };

    challengeApiService = {
      getPhaseDetails:
        createMockMethod<ChallengeApiService['getPhaseDetails']>(),
      advancePhase: createMockMethod<ChallengeApiService['advancePhase']>(),
      getChallengePhases:
        createMockMethod<ChallengeApiService['getChallengePhases']>(),
      getChallengeById:
        createMockMethod<ChallengeApiService['getChallengeById']>(),
      cancelChallenge:
        createMockMethod<ChallengeApiService['cancelChallenge']>(),
      createPostMortemPhase:
        createMockMethod<ChallengeApiService['createPostMortemPhase']>(),
    };
    challengeApiService.cancelChallenge.mockResolvedValue(undefined);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: 'challenge-1',
      phases: [
        createPhase({
          id: 'phase-1',
          phaseId: 'phase-1',
          name: 'Review',
        }),
      ],
      reviewers: [
        {
          id: 'reviewer-config-1',
          scorecardId: 'scorecard-1',
          isMemberReview: true,
          memberReviewerCount: 1,
          phaseId: 'phase-1',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: null,
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);
    challengeApiService.createPostMortemPhase.mockResolvedValue(
      createPhase({ name: 'Post-Mortem' }),
    );

    phaseReviewService = {
      handlePhaseOpened: jest.fn(),
    } as unknown as jest.Mocked<PhaseReviewService>;

    reviewAssignmentService = {
      ensureAssignmentsOrSchedule: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<ReviewAssignmentService>;

    challengeCompletionService = {
      finalizeChallenge: jest.fn().mockResolvedValue(true),
      assignCheckpointWinners: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<ChallengeCompletionService>;

    financeApiService = {
      generateChallengePayments: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<FinanceApiService>;

    reviewService = {
      getPendingReviewCount:
        createMockMethod<ReviewService['getPendingReviewCount']>(),
      getMarathonMatchReviewReadiness:
        createMockMethod<ReviewService['getMarathonMatchReviewReadiness']>(),
      getPendingAppealCount:
        createMockMethod<ReviewService['getPendingAppealCount']>(),
      getPendingAiDecisionsEscalationsCount:
        createMockMethod<
          ReviewService['getPendingAiDecisionsEscalationsCount']
        >(),
      getTotalAppealCount:
        createMockMethod<ReviewService['getTotalAppealCount']>(),
      getActiveContestSubmissions:
        createMockMethod<ReviewService['getActiveContestSubmissions']>(),
      isAiGatingAwaitingPass:
        createMockMethod<ReviewService['isAiGatingAwaitingPass']>(),
      getContestSubmissionsForLatestSelection:
        createMockMethod<
          ReviewService['getContestSubmissionsForLatestSelection']
        >(),
      getFailedScreeningSubmissionIds:
        createMockMethod<ReviewService['getFailedScreeningSubmissionIds']>(),
      getPassedScreeningSubmissionIds:
        createMockMethod<ReviewService['getPassedScreeningSubmissionIds']>(),
      getCompletedReviewCountForPhase:
        createMockMethod<ReviewService['getCompletedReviewCountForPhase']>(),
      getInProgressAiWorkflowRunCount:
        createMockMethod<ReviewService['getInProgressAiWorkflowRunCount']>(),
      isInstantReviewEnabledForChallenge:
        createMockMethod<ReviewService['isInstantReviewEnabledForChallenge']>(),
    };
    reviewService.getTotalAppealCount.mockResolvedValue(1);
    reviewService.getPendingAppealCount.mockResolvedValue(0);
    reviewService.getPendingAiDecisionsEscalationsCount.mockResolvedValue(0);
    reviewService.getPendingReviewCount.mockResolvedValue(0);
    reviewService.getMarathonMatchReviewReadiness.mockResolvedValue({
      expectedSubmissionCount: 0,
      reviewedSubmissionCount: 0,
      completedSubmissionCount: 0,
      finalScoreSubmissionCount: 0,
    });
    reviewService.getCompletedReviewCountForPhase.mockResolvedValue(1);
    reviewService.getActiveContestSubmissions.mockResolvedValue([]);
    reviewService.getContestSubmissionsForLatestSelection.mockResolvedValue([]);
    reviewService.getFailedScreeningSubmissionIds.mockResolvedValue(new Set());
    reviewService.getPassedScreeningSubmissionIds.mockResolvedValue(new Set());
    reviewService.getInProgressAiWorkflowRunCount.mockResolvedValue(0);
    reviewService.isInstantReviewEnabledForChallenge.mockResolvedValue(false);

    resourcesService = {
      hasSubmitterResource: jest.fn().mockResolvedValue(true),
      getResourcesByRoleNames: jest.fn().mockResolvedValue([]),
      getReviewerResources: jest.fn().mockResolvedValue([{} as any]),
      ensureResourcesForMembers: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<ResourcesService>;

    phaseChangeNotificationService = {
      sendPhaseChangeNotification: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<PhaseChangeNotificationService>;

    configService = {
      get: jest.fn().mockReturnValue(undefined),
    } as unknown as jest.Mocked<ConfigService>;

    first2FinishService = {
      handleIterativePhaseClosed: jest.fn().mockResolvedValue(undefined),
      handleIterativePhaseOpened: jest.fn().mockResolvedValue(undefined),
      handleSubmissionByChallengeId: jest.fn().mockResolvedValue(undefined),
      isFirst2FinishChallenge: jest.fn().mockReturnValue(false),
    } as unknown as jest.Mocked<First2FinishService>;

    scheduler = new SchedulerService(
      kafkaService as unknown as KafkaService,
      challengeApiService as unknown as ChallengeApiService,
      phaseReviewService,
      reviewAssignmentService,
      challengeCompletionService,
      financeApiService,
      reviewService as unknown as ReviewService,
      resourcesService,
      phaseChangeNotificationService,
      configService,
      first2FinishService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('defers closing review phases when pending reviews exist', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingReviewCount.mockResolvedValue(2);

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(reviewService.getPendingReviewCount).toHaveBeenCalledWith(
      payload.phaseId,
      payload.challengeId,
    );
    expect(scheduleSpy).toHaveBeenCalledTimes(1);

    const [rescheduledPayload] = scheduleSpy.mock.calls[0];
    expect(rescheduledPayload.state).toBe('END');
    expect(rescheduledPayload.phaseId).toBe(payload.phaseId);
    expect(rescheduledPayload.challengeId).toBe(payload.challengeId);
    expect(rescheduledPayload.retryForDate).toBe(phaseDetails.scheduledEndDate);
    expect(rescheduledPayload.date).toBeDefined();
    expect(
      new Date(rescheduledPayload.date as string).getTime(),
    ).toBeGreaterThan(Date.now());
  });

  it('defers closing review phases when pending escalation requests exist', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingReviewCount.mockResolvedValue(0);
    reviewService.getPendingAiDecisionsEscalationsCount.mockResolvedValue(3);

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(reviewService.getPendingReviewCount).toHaveBeenCalledWith(
      payload.phaseId,
      payload.challengeId,
    );
    expect(
      reviewService.getPendingAiDecisionsEscalationsCount,
    ).toHaveBeenCalledWith(payload.challengeId);
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('defers closing review phases when no reviewers are defined', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [phaseDetails],
      reviewers: [],
      legacy: {},
    } as unknown as IChallenge);

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('defers closing review phases when no reviews are completed', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getCompletedReviewCountForPhase.mockResolvedValue(0);

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('defers closing Marathon Match review phases when latest submissions are missing review records', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      type: 'marathon match',
      phases: [phaseDetails],
      reviewers: [],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getMarathonMatchReviewReadiness.mockResolvedValue({
      expectedSubmissionCount: 2,
      reviewedSubmissionCount: 1,
      completedSubmissionCount: 1,
      finalScoreSubmissionCount: 1,
    });

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(reviewService.getMarathonMatchReviewReadiness).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
    );
    expect(reviewService.getPendingReviewCount).not.toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('defers closing Marathon Match review phases when latest submissions are missing final scores', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      type: 'marathon match',
      phases: [phaseDetails],
      reviewers: [],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getMarathonMatchReviewReadiness.mockResolvedValue({
      expectedSubmissionCount: 2,
      reviewedSubmissionCount: 2,
      completedSubmissionCount: 2,
      finalScoreSubmissionCount: 1,
    });

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(reviewService.getMarathonMatchReviewReadiness).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
    );
    expect(reviewService.getPendingReviewCount).not.toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('defers opening review phases when required reviewers are not assigned', async () => {
    const payload = createPayload({
      state: 'START',
      phaseTypeName: 'Review',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: false,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewAssignmentService.ensureAssignmentsOrSchedule.mockResolvedValue(
      false,
    );

    await scheduler.advancePhase(payload);

    const assignmentCalls =
      reviewAssignmentService.ensureAssignmentsOrSchedule.mock.calls;
    expect(assignmentCalls).toHaveLength(1);
    expect(assignmentCalls[0][0]).toBe(payload.challengeId);
    expect(assignmentCalls[0][1]).toEqual(phaseDetails);
    expect(assignmentCalls[0][2]).toEqual(expect.any(Function));
    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
  });

  it('defers opening screening phases when a screener is not assigned', async () => {
    const payload = createPayload({
      state: 'START',
      phaseTypeName: 'Screening',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Screening',
      isOpen: false,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewAssignmentService.ensureAssignmentsOrSchedule.mockResolvedValue(
      false,
    );

    await scheduler.advancePhase(payload);

    expect(
      reviewAssignmentService.ensureAssignmentsOrSchedule,
    ).toHaveBeenCalledWith(
      payload.challengeId,
      phaseDetails,
      expect.any(Function),
    );
    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
  });

  it('repairs iterative assignment when iterative review opens', async () => {
    const payload = createPayload({
      state: 'START',
      phaseTypeName: ITERATIVE_REVIEW_PHASE_NAME,
      operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: ITERATIVE_REVIEW_PHASE_NAME,
      isOpen: false,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.advancePhase.mockResolvedValue({
      success: true,
      message: 'opened iterative review',
      updatedPhases: [
        {
          ...phaseDetails,
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        },
      ],
    });

    await scheduler.advancePhase(payload);

    expect(phaseReviewService.handlePhaseOpened.mock.calls).toContainEqual([
      payload.challengeId,
      payload.phaseId,
    ]);
    expect(
      first2FinishService.handleIterativePhaseOpened.mock.calls,
    ).toContainEqual([payload.challengeId, payload.phaseId]);
    expect(
      first2FinishService.handleSubmissionByChallengeId.mock.calls,
    ).toHaveLength(0);
  });

  it('does not recursively refresh when First2Finish opens a seeded iterative phase', async () => {
    const payload = createPayload({
      state: 'START',
      phaseTypeName: ITERATIVE_REVIEW_PHASE_NAME,
      operator: AutopilotOperator.SYSTEM,
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: ITERATIVE_REVIEW_PHASE_NAME,
      isOpen: false,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.advancePhase.mockResolvedValue({
      success: true,
      message: 'opened iterative review',
      updatedPhases: [
        {
          ...phaseDetails,
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        },
      ],
    });

    await scheduler.advancePhase(payload);

    expect(phaseReviewService.handlePhaseOpened.mock.calls).toContainEqual([
      payload.challengeId,
      payload.phaseId,
    ]);
    expect(
      first2FinishService.handleIterativePhaseOpened.mock.calls,
    ).toHaveLength(0);
    expect(
      first2FinishService.handleSubmissionByChallengeId.mock.calls,
    ).toHaveLength(0);
  });

  it('opens appeals immediately after closing review even when successors are not returned', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'template-review',
      name: 'Review',
      isOpen: true,
    });

    const appealsPhase = createPhase({
      id: 'phase-appeals',
      phaseId: 'template-appeals',
      name: 'Appeals',
      isOpen: false,
      actualStartDate: null,
      actualEndDate: null,
      scheduledStartDate: new Date(
        Date.now() + 2 * 60 * 60 * 1000,
      ).toISOString(),
      scheduledEndDate: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.advancePhase.mockResolvedValue({
      success: true,
      message: 'closed review',
      updatedPhases: [phaseDetails, appealsPhase],
    });

    const callback = jest.fn();
    scheduler.setPhaseChainCallback(callback);

    await scheduler.advancePhase(payload);

    expect(callback).toHaveBeenCalledWith(
      payload.challengeId,
      payload.projectId,
      payload.projectStatus,
      [expect.objectContaining({ id: appealsPhase.id })],
    );
  });

  it('opens appeals directly after closing review when phase chain callback is missing', async () => {
    const payload = createPayload();
    const reviewPhase = createPhase({
      id: payload.phaseId,
      phaseId: 'template-review',
      name: 'Review',
      isOpen: true,
    });
    const appealsPhase = createPhase({
      id: 'phase-appeals',
      phaseId: 'template-appeals',
      name: 'Appeals',
      isOpen: false,
      actualStartDate: null,
      actualEndDate: null,
    });

    challengeApiService.getPhaseDetails.mockImplementation(
      (_challengeId, phaseId) => {
        if (phaseId === reviewPhase.id) {
          return Promise.resolve(reviewPhase);
        }
        if (phaseId === appealsPhase.id) {
          return Promise.resolve(appealsPhase);
        }
        return Promise.resolve(null);
      },
    );

    challengeApiService.advancePhase.mockImplementation(
      (_challengeId, phaseId, operation) => {
        if (phaseId === reviewPhase.id && operation === 'close') {
          return Promise.resolve({
            success: true,
            message: 'closed review',
            updatedPhases: [reviewPhase, appealsPhase],
            next: {
              operation: 'open',
              phases: [appealsPhase],
            },
          });
        }

        if (phaseId === appealsPhase.id && operation === 'open') {
          return Promise.resolve({
            success: true,
            message: 'opened appeals',
            updatedPhases: [appealsPhase],
          });
        }

        return Promise.resolve({
          success: true,
          message: 'ok',
          updatedPhases: [],
        });
      },
    );

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      appealsPhase.id,
      'open',
    );
    expect(
      phaseChangeNotificationService.sendPhaseChangeNotification,
    ).toHaveBeenCalledWith({
      challengeId: payload.challengeId,
      phaseId: appealsPhase.id,
      operation: 'open',
    });
  });

  it('closes review phases when no pending reviews remain', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [phaseDetails],
      reviewers: [
        {
          id: 'checkpoint-reviewer-config',
          scorecardId: 'checkpoint-scorecard',
          isMemberReview: true,
          memberReviewerCount: 1,
          phaseId: payload.phaseId,
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: null,
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getPendingReviewCount.mockResolvedValue(0);

    const advancePhaseResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValue(advancePhaseResponse);

    await scheduler.advancePhase(payload);

    expect(reviewService.getPendingReviewCount).toHaveBeenCalled();
    expect(
      reviewService.getPendingAiDecisionsEscalationsCount,
    ).toHaveBeenCalledWith(payload.challengeId);
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('closes Marathon Match review phases after review records exist and all latest submissions have final scores', async () => {
    const payload = createPayload();
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      type: 'marathon match',
      phases: [phaseDetails],
      reviewers: [],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getMarathonMatchReviewReadiness.mockResolvedValue({
      expectedSubmissionCount: 2,
      reviewedSubmissionCount: 2,
      completedSubmissionCount: 1,
      finalScoreSubmissionCount: 2,
    });
    reviewService.getPendingReviewCount.mockResolvedValue(1);

    const advancePhaseResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValue(advancePhaseResponse);

    await scheduler.advancePhase(payload);

    expect(reviewService.getMarathonMatchReviewReadiness).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
    );
    expect(reviewService.getPendingReviewCount).not.toHaveBeenCalled();
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('defers closing AI Screening when AI workflows are in progress', async () => {
    const payload = createPayload({
      phaseId: 'ai-screening-phase',
      phaseTypeName: 'AI Screening',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [phaseDetails],
      reviewers: [
        {
          id: 'reviewer-config-ai',
          scorecardId: 'scorecard-ai',
          isMemberReview: false,
          memberReviewerCount: 0,
          phaseId: 'ai-screening-template',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: 'workflow-ai-1',
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getInProgressAiWorkflowRunCount.mockResolvedValue(3);

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('rescheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(reviewService.getInProgressAiWorkflowRunCount).toHaveBeenCalledWith(
      payload.challengeId,
      ['workflow-ai-1'],
    );
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('retries AI Screening until an eligible submission passes or is unlocked', async () => {
    const payload = createPayload({
      phaseId: 'ai-screening',
      phaseTypeName: 'AI Screening',
    });
    const phase = createPhase({
      id: payload.phaseId,
      name: 'AI Screening',
      isOpen: true,
    });
    challengeApiService.getPhaseDetails.mockResolvedValue(phase);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [phase],
    } as IChallenge);
    reviewService.getContestSubmissionsForLatestSelection.mockResolvedValue([
      { id: 'latest', memberId: 'member', isLatest: true, submissionRank: 1 },
      { id: 'older', memberId: 'member', isLatest: false, submissionRank: 2 },
    ]);
    reviewService.isAiGatingAwaitingPass
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const schedule = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('scheduled');
    await scheduler.advancePhase(payload);
    expect(reviewService.isAiGatingAwaitingPass).toHaveBeenCalledWith(
      payload.challengeId,
      ['latest'],
    );
    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({ phaseId: phase.id, state: 'END' }),
    );
    await scheduler.advancePhase(payload);
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      phase.id,
      'close',
    );
  });

  it('closes AI Screening when no AI workflows are in progress', async () => {
    const payload = createPayload({
      phaseId: 'ai-screening-phase',
      phaseTypeName: 'AI Screening',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [phaseDetails],
      reviewers: [
        {
          id: 'reviewer-config-ai',
          scorecardId: 'scorecard-ai',
          isMemberReview: false,
          memberReviewerCount: 0,
          phaseId: 'ai-screening-template',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: 'workflow-ai-1',
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getInProgressAiWorkflowRunCount.mockResolvedValue(0);
    challengeApiService.advancePhase.mockResolvedValue({
      success: true,
      message: 'closed ai screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-screening-template',
          name: 'AI Screening',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    });

    await scheduler.advancePhase(payload);

    expect(reviewService.getInProgressAiWorkflowRunCount).toHaveBeenCalledWith(
      payload.challengeId,
      ['workflow-ai-1'],
    );
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('auto-closes AI Screening phase immediately when no AI workflows are in progress on open', async () => {
    const payload = createPayload({
      state: 'START',
      phaseId: 'ai-screening-phase',
      phaseTypeName: 'AI Screening',
    });

    const closedPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: false,
    });
    const openPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails
      .mockResolvedValueOnce(closedPhaseDetails)
      .mockResolvedValueOnce(openPhaseDetails);

    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [closedPhaseDetails],
      reviewers: [
        {
          id: 'reviewer-config-ai',
          scorecardId: 'scorecard-ai',
          isMemberReview: false,
          memberReviewerCount: 0,
          phaseId: 'ai-screening-template',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: 'workflow-ai-1',
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);

    reviewService.isInstantReviewEnabledForChallenge.mockResolvedValue(true);
    reviewService.getInProgressAiWorkflowRunCount.mockResolvedValue(0);

    const openResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'opened ai screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-screening-template',
          name: 'AI Screening',
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        }),
      ],
    };

    const closeResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed ai screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-screening-template',
          name: 'AI Screening',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase
      .mockResolvedValueOnce(openResponse)
      .mockResolvedValueOnce(closeResponse);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).toHaveBeenNthCalledWith(
      1,
      payload.challengeId,
      payload.phaseId,
      'open',
    );
    expect(reviewService.getInProgressAiWorkflowRunCount).toHaveBeenCalledWith(
      payload.challengeId,
      ['workflow-ai-1'],
    );
    expect(challengeApiService.advancePhase).toHaveBeenNthCalledWith(
      2,
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('keeps AI Screening phase open when AI workflows are in progress on open', async () => {
    const payload = createPayload({
      state: 'START',
      phaseId: 'ai-screening-phase',
      phaseTypeName: 'AI Screening',
    });

    const closedPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: false,
    });
    const openPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails
      .mockResolvedValueOnce(closedPhaseDetails)
      .mockResolvedValueOnce(openPhaseDetails);

    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [closedPhaseDetails],
      reviewers: [
        {
          id: 'reviewer-config-ai',
          scorecardId: 'scorecard-ai',
          isMemberReview: false,
          memberReviewerCount: 0,
          phaseId: 'ai-screening-template',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: 'workflow-ai-1',
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);

    reviewService.isInstantReviewEnabledForChallenge.mockResolvedValue(true);
    reviewService.getInProgressAiWorkflowRunCount.mockResolvedValue(3);

    const openResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'opened ai screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-screening-template',
          name: 'AI Screening',
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValueOnce(openResponse);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).toHaveBeenCalledTimes(1);
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'open',
    );
    expect(reviewService.getInProgressAiWorkflowRunCount).toHaveBeenCalledWith(
      payload.challengeId,
      ['workflow-ai-1'],
    );
    expect(challengeApiService.advancePhase).not.toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('emits AI phase opened event when opening AI Screening with instantReview disabled', async () => {
    const payload = createPayload({
      state: 'START',
      phaseId: 'ai-screening-phase',
      phaseTypeName: 'AI Screening',
    });

    const closedPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: false,
    });
    const openPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails
      .mockResolvedValueOnce(closedPhaseDetails)
      .mockResolvedValueOnce(openPhaseDetails);

    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [closedPhaseDetails],
      reviewers: [
        {
          id: 'reviewer-config-ai',
          scorecardId: 'scorecard-ai',
          isMemberReview: false,
          memberReviewerCount: 0,
          phaseId: 'ai-screening-template',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: 'workflow-ai-1',
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);

    reviewService.isInstantReviewEnabledForChallenge.mockResolvedValue(false);

    const openResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'opened ai screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-screening-template',
          name: 'AI Screening',
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValueOnce(openResponse);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'open',
    );
    expect(kafkaService.produce).toHaveBeenCalledWith(
      'autopilot.ai.phase.opened',
      expect.objectContaining({
        topic: 'autopilot.ai.phase.opened',
        payload: expect.objectContaining({
          challengeId: payload.challengeId,
          phaseId: payload.phaseId,
          state: 'START',
        }),
      }),
    );
  });

  it('emits AI phase opened event when opening AI Review with instantReview disabled', async () => {
    const payload = createPayload({
      state: 'START',
      phaseId: 'ai-review-phase',
      phaseTypeName: 'AI Review',
    });

    const closedPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-review-template',
      name: 'AI Review',
      isOpen: false,
    });
    const openPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-review-template',
      name: 'AI Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails
      .mockResolvedValueOnce(closedPhaseDetails)
      .mockResolvedValueOnce(openPhaseDetails);

    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [closedPhaseDetails],
      reviewers: [
        {
          id: 'reviewer-config-ai',
          scorecardId: 'scorecard-ai',
          isMemberReview: false,
          memberReviewerCount: 0,
          phaseId: 'ai-review-template',
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: 'workflow-ai-1',
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);

    reviewService.isInstantReviewEnabledForChallenge.mockResolvedValue(false);

    const openResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'opened ai review',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-review-template',
          name: 'AI Review',
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValueOnce(openResponse);

    await scheduler.advancePhase(payload);

    expect(
      reviewService.isInstantReviewEnabledForChallenge,
    ).toHaveBeenCalledWith(payload.challengeId);
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'open',
    );
    expect(kafkaService.produce).toHaveBeenCalledWith(
      'autopilot.ai.phase.opened',
      expect.objectContaining({
        topic: 'autopilot.ai.phase.opened',
        payload: expect.objectContaining({
          challengeId: payload.challengeId,
          phaseId: payload.phaseId,
          state: 'START',
        }),
      }),
    );
  });

  it('continues opening AI Screening phase when workflow check fails', async () => {
    const payload = createPayload({
      state: 'START',
      phaseId: 'ai-screening-phase',
      phaseTypeName: 'AI Screening',
    });

    const closedPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: false,
    });
    const openPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: 'ai-screening-template',
      name: 'AI Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails
      .mockResolvedValueOnce(closedPhaseDetails)
      .mockResolvedValueOnce(openPhaseDetails);

    challengeApiService.getChallengeById.mockRejectedValue(
      new Error('Failed to fetch challenge'),
    );

    const openResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'opened ai screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: 'ai-screening-template',
          name: 'AI Screening',
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValueOnce(openResponse);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).toHaveBeenCalledTimes(1);
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'open',
    );
    expect(challengeApiService.advancePhase).not.toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('reconciles iterative review when END transition is replayed after the phase is already closed', async () => {
    const payload = createPayload({
      phaseTypeName: ITERATIVE_REVIEW_PHASE_NAME,
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: ITERATIVE_REVIEW_PHASE_NAME,
      isOpen: false,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(
      first2FinishService.handleIterativePhaseClosed.mock.calls,
    ).toContainEqual([payload.challengeId]);
  });

  it('skips closed iterative review replay reconciliation when refresh is disabled', async () => {
    const payload = createPayload({
      phaseTypeName: ITERATIVE_REVIEW_PHASE_NAME,
      skipIterativePhaseRefresh: true,
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: ITERATIVE_REVIEW_PHASE_NAME,
      isOpen: false,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(
      first2FinishService.handleIterativePhaseClosed.mock.calls,
    ).toHaveLength(0);
  });

  it('refreshes submissions when iterative review closes', async () => {
    const payload = createPayload({
      phaseTypeName: ITERATIVE_REVIEW_PHASE_NAME,
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: ITERATIVE_REVIEW_PHASE_NAME,
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingReviewCount.mockResolvedValue(0);
    challengeApiService.advancePhase.mockResolvedValue({
      success: true,
      message: 'closed iterative review',
      updatedPhases: [],
    });

    await scheduler.advancePhase(payload);

    expect(
      first2FinishService.handleIterativePhaseClosed.mock.calls,
    ).toContainEqual([payload.challengeId]);
  });

  it('skips iterative submission refresh when instructed', async () => {
    const payload = createPayload({
      phaseTypeName: ITERATIVE_REVIEW_PHASE_NAME,
      skipIterativePhaseRefresh: true,
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: ITERATIVE_REVIEW_PHASE_NAME,
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingReviewCount.mockResolvedValue(0);
    challengeApiService.advancePhase.mockResolvedValue({
      success: true,
      message: 'closed iterative review',
      updatedPhases: [],
    });

    await scheduler.advancePhase(payload);

    expect(
      first2FinishService.handleIterativePhaseClosed.mock.calls,
    ).toHaveLength(0);
  });

  it('assigns checkpoint winners after closing checkpoint review', async () => {
    const payload = createPayload({
      phaseId: 'checkpoint-phase',
      phaseTypeName: 'Checkpoint Review',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Checkpoint Review',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    challengeApiService.getChallengeById.mockResolvedValue({
      id: payload.challengeId,
      phases: [phaseDetails],
      reviewers: [
        {
          id: 'checkpoint-reviewer-config',
          scorecardId: 'checkpoint-scorecard',
          isMemberReview: true,
          memberReviewerCount: 1,
          phaseId: phaseDetails.phaseId,
          fixedAmount: null,
          baseCoefficient: null,
          incrementalCoefficient: null,
          type: null,
          aiWorkflowId: null,
          shouldOpenOpportunity: false,
        },
      ],
      legacy: {},
    } as unknown as IChallenge);
    reviewService.getPendingReviewCount.mockResolvedValue(0);

    const advancePhaseResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed checkpoint review',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          name: 'Checkpoint Review',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
        createPhase({
          id: 'next-phase',
          phaseId: 'next-phase',
          name: 'Final Review',
          isOpen: true,
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValue(advancePhaseResponse);

    await scheduler.advancePhase(payload);

    expect(
      challengeCompletionService.assignCheckpointWinners.mock.calls,
    ).toContainEqual([payload.challengeId, payload.phaseId]);
  });

  it('defers closing appeals phases when pending appeal responses exist', async () => {
    const payload = createPayload({
      phaseId: 'appeals-phase',
      phaseTypeName: 'Appeals Response',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Appeals Response',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingAppealCount.mockResolvedValue(2);

    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('appeals-rescheduled');

    await scheduler.advancePhase(payload);

    expect(reviewService.getPendingAppealCount).toHaveBeenCalledWith(
      payload.challengeId,
    );
    expect(reviewService.getPendingReviewCount).not.toHaveBeenCalled();
    expect(challengeApiService.advancePhase).not.toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  it('closes appeals phase without pending appeal check', async () => {
    const payload = createPayload({
      phaseId: 'appeals-phase',
      phaseTypeName: 'Appeals',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Appeals',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingAppealCount.mockResolvedValue(0);

    const advancePhaseResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed appeals',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          name: 'Appeals',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValue(advancePhaseResponse);

    await scheduler.advancePhase(payload);

    expect(reviewService.getPendingAppealCount).not.toHaveBeenCalled();
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('closes appeals response phase when all responses are in', async () => {
    const payload = createPayload({
      phaseId: 'appeals-response-phase',
      phaseTypeName: 'Appeals Response',
    });
    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Appeals Response',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingAppealCount.mockResolvedValue(0);

    const advancePhaseResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed appeals response',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          name: 'Appeals Response',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase.mockResolvedValue(advancePhaseResponse);

    await scheduler.advancePhase(payload);

    expect(reviewService.getPendingAppealCount).toHaveBeenCalledWith(
      payload.challengeId,
    );
    expect(challengeApiService.advancePhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      'close',
    );
  });

  it('auto-closes appeals response phase immediately when no appeals exist on open', async () => {
    const payload = createPayload({
      state: 'START',
      phaseId: 'appeals-response-phase',
      phaseTypeName: 'Appeals Response',
    });

    const closedPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Appeals Response',
      isOpen: false,
    });
    const openPhaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Appeals Response',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails
      .mockResolvedValueOnce(closedPhaseDetails)
      .mockResolvedValueOnce(openPhaseDetails);

    reviewService.getTotalAppealCount.mockResolvedValue(0);
    reviewService.getPendingAppealCount.mockResolvedValue(0);

    const openResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'opened appeals response',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          name: 'Appeals Response',
          isOpen: true,
          actualStartDate: new Date().toISOString(),
        }),
      ],
    };

    const closeResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed appeals response',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          name: 'Appeals Response',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };

    challengeApiService.advancePhase
      .mockResolvedValueOnce(openResponse)
      .mockResolvedValueOnce(closeResponse);

    await scheduler.advancePhase(payload);

    expect(challengeApiService.advancePhase).toHaveBeenNthCalledWith(
      1,
      payload.challengeId,
      payload.phaseId,
      'open',
    );
    expect(reviewService.getTotalAppealCount).toHaveBeenCalledWith(
      payload.challengeId,
    );
    expect(challengeApiService.advancePhase).toHaveBeenNthCalledWith(
      2,
      payload.challengeId,
      payload.phaseId,
      'close',
    );
    expect(reviewService.getPendingAppealCount).toHaveBeenCalledWith(
      payload.challengeId,
    );
  });

  it('cancels a limited Design challenge when all latest eligible submissions fail screening', async () => {
    const payload = createPayload({
      phaseId: 'screening-phase',
      phaseTypeName: 'Screening',
    });

    const phaseDetails = createPhase({
      id: payload.phaseId,
      phaseId: payload.phaseId,
      name: 'Screening',
      isOpen: true,
    });

    challengeApiService.getPhaseDetails.mockResolvedValue(phaseDetails);
    reviewService.getPendingReviewCount.mockResolvedValue(0);
    reviewService.getActiveContestSubmissions.mockResolvedValue([
      {
        id: 'oldest-submission',
        memberId: 'member-1',
        isLatest: false,
        submissionRank: 3,
      },
      {
        id: 'second-submission',
        memberId: 'member-1',
        isLatest: false,
        submissionRank: 2,
      },
      {
        id: 'latest-submission',
        memberId: 'member-1',
        isLatest: true,
        submissionRank: 1,
      },
    ]);
    reviewService.getFailedScreeningSubmissionIds.mockResolvedValue(
      new Set(['oldest-submission', 'second-submission', 'latest-submission']),
    );
    reviewService.getPassedScreeningSubmissionIds.mockResolvedValue(new Set());

    const challenge = {
      id: payload.challengeId,
      phases: [],
      reviewers: [],
      track: 'Design',
      metadata: {
        submissionLimit: JSON.stringify({
          unlimited: 'false',
          limit: 'true',
          count: '2',
        }),
      },
      legacy: { screeningScorecardId: 'screening-scorecard' },
    } as unknown as IChallenge;
    challengeApiService.getChallengeById.mockResolvedValue(challenge);

    const postMortemPhase = createPhase({
      id: 'post-mortem-phase',
      phaseId: 'post-mortem-template',
      name: 'Post-Mortem',
      isOpen: true,
    });
    challengeApiService.createPostMortemPhase.mockResolvedValue(
      postMortemPhase,
    );

    const advancePhaseResponse: Awaited<
      ReturnType<ChallengeApiService['advancePhase']>
    > = {
      success: true,
      message: 'closed screening',
      updatedPhases: [
        createPhase({
          id: payload.phaseId,
          phaseId: payload.phaseId,
          name: 'Screening',
          isOpen: false,
          actualEndDate: new Date().toISOString(),
        }),
      ],
    };
    challengeApiService.advancePhase.mockResolvedValue(advancePhaseResponse);

    const schedulerInternals = scheduler as unknown as SchedulerTestInternals;
    const coverageSpy = jest
      .spyOn(schedulerInternals, 'verifyReviewerCoverage')
      .mockResolvedValue({ satisfied: true, expected: 0, actual: 0 });
    const scheduleSpy = jest
      .spyOn(scheduler, 'schedulePhaseTransition')
      .mockResolvedValue('post-mortem-scheduled');

    await scheduler.advancePhase(payload);

    expect(challengeApiService.cancelChallenge).toHaveBeenCalledWith(
      payload.challengeId,
      ChallengeStatusEnum.CANCELLED_FAILED_SCREENING,
    );
    expect(reviewService.getFailedScreeningSubmissionIds).toHaveBeenCalledWith(
      payload.challengeId,
      ['screening-scorecard'],
    );
    expect(
      financeApiService.generateChallengePayments.mock.calls,
    ).toContainEqual([payload.challengeId]);
    expect(challengeApiService.createPostMortemPhase).toHaveBeenCalledWith(
      payload.challengeId,
      payload.phaseId,
      expect.any(Number),
    );
    expect(scheduleSpy).toHaveBeenCalled();

    coverageSpy.mockRestore();
    scheduleSpy.mockRestore();
  });

  describe('handleSubmissionPhaseClosed', () => {
    /** Builds an active challenge whose final submission phase has closed. */
    const closedSubmissionChallenge = (): IChallenge =>
      ({
        id: 'challenge-1',
        projectId: 123,
        status: 'ACTIVE',
        type: 'Challenge',
        phases: [
          createPhase({
            id: 'submission-phase',
            name: 'Submission',
            isOpen: false,
            actualEndDate: new Date().toISOString(),
          }),
          createPhase({ id: 'review-phase', name: 'Review' }),
        ],
      }) as IChallenge;

    it('recovers a challenge stranded in Review after an empty Submission closed', async () => {
      const challenge = closedSubmissionChallenge();
      challengeApiService.createPostMortemPhase.mockResolvedValue(
        createPhase({
          id: 'post-mortem-phase',
          name: 'Post-Mortem',
        }),
      );
      jest
        .spyOn(
          scheduler as unknown as SchedulerTestInternals,
          'createPostMortemPendingReviews',
        )
        .mockResolvedValue(undefined);
      const schedule = jest
        .spyOn(scheduler, 'schedulePhaseTransition')
        .mockResolvedValue('scheduled');

      expect(await scheduler.reconcileClosedSubmission(challenge)).toBe(true);
      expect(challengeApiService.createPostMortemPhase).toHaveBeenCalledWith(
        challenge.id,
        'submission-phase',
        expect.any(Number),
      );
      expect(challengeApiService.cancelChallenge).toHaveBeenCalledWith(
        challenge.id,
        ChallengeStatusEnum.CANCELLED_ZERO_SUBMISSIONS,
      );
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          phaseId: 'post-mortem-phase',
          state: 'END',
        }),
      );
    });

    it('keeps an AI-locked contest submission out of the zero-submission workflow', async () => {
      reviewService.getContestSubmissionsForLatestSelection.mockResolvedValue([
        {
          id: 'submission-1',
          memberId: 'member',
          isLatest: true,
          submissionRank: 1,
        },
      ]);
      expect(
        await scheduler.reconcileClosedSubmission(closedSubmissionChallenge()),
      ).toBe(false);
      expect(challengeApiService.createPostMortemPhase).not.toHaveBeenCalled();
      expect(challengeApiService.cancelChallenge).not.toHaveBeenCalled();
    });

    it.each([
      'ACTIVE_SUBMISSION',
      'UNSTARTED_SUBMISSION',
      'CHECKPOINT',
      'POST_MORTEM',
      'TOPGEAR',
      'CANCELLED',
    ])('does not recover a challenge with %s', async (scenario) => {
      const challenge = closedSubmissionChallenge();
      if (scenario === 'ACTIVE_SUBMISSION') challenge.phases[0].isOpen = true;
      if (scenario === 'UNSTARTED_SUBMISSION')
        challenge.phases[0].actualEndDate = null;
      if (scenario === 'CHECKPOINT')
        challenge.phases[0].name = 'Checkpoint Submission';
      if (scenario === 'POST_MORTEM')
        challenge.phases.push(createPhase({ name: 'Post-Mortem' }));
      if (scenario === 'TOPGEAR') challenge.type = 'Topgear Task';
      if (scenario === 'CANCELLED')
        challenge.status = 'CANCELLED_CLIENT_REQUEST';

      expect(await scheduler.reconcileClosedSubmission(challenge)).toBe(false);
      expect(
        reviewService.getContestSubmissionsForLatestSelection,
      ).not.toHaveBeenCalled();
      expect(challengeApiService.createPostMortemPhase).not.toHaveBeenCalled();
    });

    it('does not chain into Review when post-mortem setup fails after Submission closes', async () => {
      const payload = createPayload({
        phaseId: 'submission-phase',
        phaseTypeName: 'Submission',
      });
      challengeApiService.getPhaseDetails.mockResolvedValue(
        createPhase({
          id: payload.phaseId,
          name: 'Submission',
        }),
      );
      challengeApiService.advancePhase.mockResolvedValue({
        success: true,
        message: 'Submission closed',
        updatedPhases: [],
        next: { phases: [createPhase({ id: 'review-phase', isOpen: false })] },
      });
      challengeApiService.createPostMortemPhase.mockRejectedValue(
        new Error('Post-mortem unavailable'),
      );
      const phaseChain = jest.fn();
      scheduler.setPhaseChainCallback(phaseChain);

      await scheduler.advancePhase(payload);

      expect(challengeApiService.createPostMortemPhase).toHaveBeenCalled();
      expect(phaseChain).not.toHaveBeenCalled();
      expect(
        challengeCompletionService.finalizeChallenge,
      ).not.toHaveBeenCalled();
    });

    it('cancels challenge as zero submissions while keeping post-mortem open', async () => {
      const payload = createPayload({
        phaseId: 'submission-phase',
        phaseTypeName: 'Submission',
      });

      const postMortemPhase = createPhase({
        id: 'post-mortem-phase',
        name: 'Post-Mortem',
      });

      challengeApiService.createPostMortemPhase.mockResolvedValue(
        postMortemPhase,
      );

      const schedulerInternals = scheduler as unknown as SchedulerTestInternals;
      const pendingReviewSpy = jest
        .spyOn(schedulerInternals, 'createPostMortemPendingReviews')
        .mockResolvedValue(undefined);
      const scheduleSpy = jest
        .spyOn(scheduler, 'schedulePhaseTransition')
        .mockResolvedValue('scheduled-job');

      const result =
        await schedulerInternals.handleSubmissionPhaseClosed(payload);

      expect(result).toBe(true);
      expect(resourcesService.hasSubmitterResource.mock.calls).toContainEqual([
        payload.challengeId,
        expect.any(Array),
      ]);
      expect(challengeApiService.cancelChallenge).toHaveBeenCalledWith(
        payload.challengeId,
        ChallengeStatusEnum.CANCELLED_ZERO_SUBMISSIONS,
      );
      expect(scheduleSpy).toHaveBeenCalled();

      pendingReviewSpy.mockRestore();
      scheduleSpy.mockRestore();
    });

    it('cancels challenge as zero registrations when no submitters exist', async () => {
      resourcesService.hasSubmitterResource.mockResolvedValue(false);

      const payload = createPayload({
        phaseId: 'submission-phase',
        phaseTypeName: 'Submission',
      });

      const postMortemPhase = createPhase({
        id: 'post-mortem-phase',
        name: 'Post-Mortem',
      });

      challengeApiService.createPostMortemPhase.mockResolvedValue(
        postMortemPhase,
      );

      const schedulerInternals = scheduler as unknown as SchedulerTestInternals;
      const pendingReviewSpy = jest
        .spyOn(schedulerInternals, 'createPostMortemPendingReviews')
        .mockResolvedValue(undefined);
      const scheduleSpy = jest
        .spyOn(scheduler, 'schedulePhaseTransition')
        .mockResolvedValue('scheduled-job');

      await schedulerInternals.handleSubmissionPhaseClosed(payload);

      expect(challengeApiService.cancelChallenge).toHaveBeenCalledWith(
        payload.challengeId,
        ChallengeStatusEnum.CANCELLED_ZERO_REGISTRATIONS,
      );

      pendingReviewSpy.mockRestore();
      scheduleSpy.mockRestore();
    });
  });

  describe('handlePostMortemPhaseClosed', () => {
    it('skips cancelling when already marked with the target status', async () => {
      const payload = createPayload({
        phaseId: 'post-mortem-phase',
        phaseTypeName: 'Post-Mortem',
      });

      challengeApiService.getChallengeById.mockResolvedValueOnce({
        id: payload.challengeId,
        phases: [],
        reviewers: [],
        legacy: {},
        status: ChallengeStatusEnum.CANCELLED_ZERO_SUBMISSIONS,
      } as unknown as IChallenge);

      const schedulerInternals = scheduler as unknown as SchedulerTestInternals;
      await schedulerInternals.handlePostMortemPhaseClosed(payload);

      expect(challengeApiService.cancelChallenge).not.toHaveBeenCalled();
    });
  });
});
