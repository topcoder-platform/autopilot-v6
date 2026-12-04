import {
  hasPendingPhaseRetry,
  matchesPhaseSchedule,
} from '../utils/phase-schedule.utils';
import { Injectable, Logger } from '@nestjs/common';
import { ChallengeStatusEnum, PrizeSetTypeEnum } from '@prisma/client';
import { ChallengeApiService } from '../../challenge/challenge-api.service';
import {
  IChallenge,
  IPhase,
  IChallengeReviewer,
} from '../../challenge/interfaces/challenge.interface';
import { SchedulerService } from './scheduler.service';
import { PhaseReviewService } from './phase-review.service';
import { ReviewAssignmentService } from './review-assignment.service';
import { ReviewService } from '../../review/review.service';
import { ReviewApiService } from '../../review/review-api.service';
import {
  AutopilotOperator,
  ChallengeUpdatePayload,
  PhaseTransitionPayload,
} from '../interfaces/autopilot.interface';
import {
  AI_REVIEW_PHASE_NAME,
  AI_SCREENING_PHASE_NAME,
  APPROVAL_PHASE_NAMES,
  CHECKPOINT_SUBMISSION_PHASE_NAME,
  DEFAULT_APPEALS_PHASE_NAMES,
  DEFAULT_APPEALS_RESPONSE_PHASE_NAMES,
  ITERATIVE_REVIEW_PHASE_NAME,
  REGISTRATION_PHASE_NAME,
  REVIEW_PHASE_NAMES,
  SCREENING_PHASE_NAMES,
  SUBMISSION_PHASE_NAME,
} from '../constants/review.constants';
import {
  getNormalizedStringArray,
  hasTransitionedToActive,
  isActiveStatus,
} from '../utils/config.utils';
import { ConfigService } from '@nestjs/config';
import {
  getMemberReviewerConfigs,
  getReviewerConfigsForPhase,
  selectScorecardId,
} from '../utils/reviewer.utils';
import { isMarathonMatchChallenge } from '../constants/challenge.constants';
import { AutopilotDbLoggerService } from './autopilot-db-logger.service';
import { FinanceApiService } from '../../finance/finance-api.service';
import { First2FinishService } from './first2finish.service';
import { MemberApiService } from '../../member-api/member-api.service';
import {
  buildChallengePointAwards,
  hasPointPlacementPrizes,
} from '../utils/challenge-points.utils';

@Injectable()
export class PhaseScheduleManager {
  private readonly logger = new Logger(PhaseScheduleManager.name);
  private readonly appealsPhaseNames: Set<string>;
  private readonly appealsResponsePhaseNames: Set<string>;
  private readonly challengeStatusCache: Map<string, string>;
  private readonly processedOpenPhaseFingerprints: Map<string, string>;
  private static readonly OVERDUE_PHASE_GRACE_PERIOD_MS = 60_000;
  private static readonly PAYABLE_CHALLENGE_STATUSES = new Set([
    'COMPLETED',
    'CANCELLED_FAILED_REVIEW',
  ]);

  constructor(
    private readonly schedulerService: SchedulerService,
    private readonly challengeApiService: ChallengeApiService,
    private readonly phaseReviewService: PhaseReviewService,
    private readonly reviewAssignmentService: ReviewAssignmentService,
    private readonly reviewService: ReviewService,
    private readonly reviewApiService: ReviewApiService,
    private readonly configService: ConfigService,
    private readonly dbLogger: AutopilotDbLoggerService,
    private readonly financeApiService: FinanceApiService,
    private readonly first2FinishService: First2FinishService,
    private readonly memberApiService?: MemberApiService,
  ) {
    this.schedulerService.setPhaseChainCallback(
      (
        challengeId: string,
        projectId: number,
        projectStatus: string,
        nextPhases: IPhase[],
      ) => {
        void this.openAndScheduleNextPhases(
          challengeId,
          projectId,
          projectStatus,
          nextPhases,
        );
      },
    );
    this.logger.log(
      `[PHASE CHAIN] Registered phase chain callback with SchedulerService (pid ${process.pid}).`,
    );

    this.appealsPhaseNames = new Set(
      getNormalizedStringArray(
        this.configService.get('autopilot.appealsPhaseNames'),
        Array.from(DEFAULT_APPEALS_PHASE_NAMES),
      ),
    );

    this.appealsResponsePhaseNames = new Set(
      getNormalizedStringArray(
        this.configService.get('autopilot.appealsResponsePhaseNames'),
        Array.from(DEFAULT_APPEALS_RESPONSE_PHASE_NAMES),
      ),
    );

    this.challengeStatusCache = new Map<string, string>();
    this.processedOpenPhaseFingerprints = new Map<string, string>();
  }

  /**
   * Reconciles completed Review and Checkpoint Review work after a missed event
   * or a stale phase-open replay. Marathon Matches still require terminal SYSTEM
   * scores for every latest submission. Human review phases require at least one
   * completed review and no pending reviews; the scheduler rechecks assignments
   * and escalations before closing. Iterative and post-mortem lifecycles retain
   * their dedicated handlers.
   * @param challenge Active challenge snapshot to reconcile.
   * @param operator Source of the challenge update or reconciliation replay.
   * @returns Number of phase closure attempts, prompting a fresh challenge read.
   * @throws Does not throw; failures are logged for the next reconciliation.
   */
  private async closeReadyReviewPhases(
    challenge: IChallenge,
    operator: ChallengeUpdatePayload['operator'],
  ): Promise<number> {
    if (!isActiveStatus(challenge.status)) {
      return 0;
    }

    const isMarathonMatch = isMarathonMatchChallenge(challenge.type);
    const openReviewPhases = (challenge.phases ?? []).filter(
      (phase) =>
        phase.isOpen === true &&
        (isMarathonMatch
          ? REVIEW_PHASE_NAMES.has(phase.name)
          : phase.name === 'Review' || phase.name === 'Checkpoint Review'),
    );

    let closedCount = 0;

    const replayOperators: string[] = [
      AutopilotOperator.SYSTEM_SYNC,
      AutopilotOperator.SYSTEM_RECOVERY,
    ];
    const isReplay = replayOperators.includes(operator);
    for (const phase of openReviewPhases) {
      try {
        if (isReplay && this.hasPendingEndRetry(challenge.id, phase)) {
          continue;
        }
        if (!isMarathonMatch) {
          const pending = await this.reviewService.getPendingReviewCount(
            phase.id,
            challenge.id,
          );
          if (pending > 0) {
            continue;
          }

          const completed =
            await this.reviewService.getCompletedReviewCountForPhase(phase.id);
          if (completed <= 0) {
            continue;
          }

          await this.schedulerService.advancePhase({
            projectId: challenge.projectId,
            challengeId: challenge.id,
            phaseId: phase.id,
            phaseTypeName: phase.name,
            state: 'END',
            operator: AutopilotOperator.SYSTEM_SYNC,
            projectStatus: challenge.status,
          });
          closedCount += 1;
          continue;
        }

        const readiness =
          await this.reviewService.getMarathonMatchReviewReadiness(
            challenge.id,
            phase.id,
          );

        if (
          readiness.expectedSubmissionCount <= 0 ||
          readiness.reviewedSubmissionCount < readiness.expectedSubmissionCount
        ) {
          this.logger.debug(
            `[MARATHON MATCH] Review phase ${phase.id} for challenge ${challenge.id} is not ready to close; review records ${readiness.reviewedSubmissionCount}/${readiness.expectedSubmissionCount}.`,
          );
          continue;
        }

        if (
          readiness.finalScoreSubmissionCount <
          readiness.expectedSubmissionCount
        ) {
          this.logger.debug(
            `[MARATHON MATCH] Review phase ${phase.id} for challenge ${challenge.id} is waiting for final SYSTEM scores ${readiness.finalScoreSubmissionCount}/${readiness.expectedSubmissionCount}.`,
          );
          continue;
        }

        this.logger.log(
          `[MARATHON MATCH] Closing Review phase ${phase.id} for challenge ${challenge.id}; all latest submissions have final SYSTEM scores (${readiness.finalScoreSubmissionCount}/${readiness.expectedSubmissionCount}).`,
        );

        await this.schedulerService.advancePhase({
          projectId: challenge.projectId,
          challengeId: challenge.id,
          phaseId: phase.id,
          phaseTypeName: phase.name,
          state: 'END',
          operator: AutopilotOperator.SYSTEM_SYNC,
          projectStatus: challenge.status,
          skipReviewCompletionCheck: true,
        });

        closedCount += 1;
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[REVIEW RECONCILIATION] Failed to reconcile Review phase ${phase.id} for challenge ${challenge.id}: ${err.message}`,
          err.stack,
        );
      }
    }

    return closedCount;
  }

  async schedulePhaseTransition(
    phaseData: PhaseTransitionPayload,
  ): Promise<string> {
    const jobId = this.schedulerService.buildJobId(
      phaseData.challengeId,
      phaseData.phaseId,
    );

    const existingJob = this.schedulerService.getScheduledTransition(jobId);
    if (hasPendingPhaseRetry(existingJob, phaseData.state, phaseData.date)) {
      return jobId;
    }
    if (existingJob) {
      this.logger.log(
        `Canceling existing schedule ${jobId} before scheduling new transition.`,
      );
      const canceled =
        await this.schedulerService.cancelScheduledTransition(jobId);
      if (!canceled) {
        this.logger.warn(
          `Failed to cancel existing schedule ${jobId} for challenge ${phaseData.challengeId}.`,
        );
      }
    }

    const newJobId =
      await this.schedulerService.schedulePhaseTransition(phaseData);

    this.logger.log(
      `Scheduled phase transition for challenge ${phaseData.challengeId}, phase ${phaseData.phaseId} at ${phaseData.date}`,
    );
    return newJobId;
  }

  async cancelPhaseTransition(
    challengeId: string,
    phaseId: string,
  ): Promise<boolean> {
    const jobId = this.schedulerService.buildJobId(challengeId, phaseId);
    const scheduledJob = this.schedulerService.getScheduledTransition(jobId);

    if (!scheduledJob) {
      this.logger.warn(
        `No active schedule found for challenge ${challengeId}, phase ${phaseId}`,
      );
      return false;
    }

    const canceled =
      await this.schedulerService.cancelScheduledTransition(jobId);
    if (canceled) {
      this.logger.log(
        `Canceled scheduled transition for phase ${phaseId} on challenge ${challengeId}`,
      );
      return true;
    }

    this.logger.warn(
      `Unable to cancel scheduled transition ${jobId}; job may have already executed.`,
    );
    return false;
  }

  async reschedulePhaseTransition(
    challengeId: string,
    newPhaseData: PhaseTransitionPayload,
  ): Promise<string> {
    const jobId = this.schedulerService.buildJobId(
      challengeId,
      newPhaseData.phaseId,
    );
    const existingJob = this.schedulerService.getScheduledTransition(jobId);
    let wasRescheduled = false;

    if (existingJob?.date && newPhaseData.date) {
      if (
        matchesPhaseSchedule(existingJob, newPhaseData.state, newPhaseData.date)
      ) {
        this.logger.log(
          `No change detected for challenge ${challengeId}, phase ${newPhaseData.phaseId}; skipping reschedule.`,
        );
        return jobId;
      }

      this.logger.log(
        `Detected change in end time for challenge ${challengeId}, phase ${newPhaseData.phaseId}; rescheduling.`,
      );
      wasRescheduled = true;
    }

    const newJobId = await this.schedulePhaseTransition(newPhaseData);

    if (wasRescheduled) {
      this.logger.log(
        `Successfully rescheduled phase ${newPhaseData.phaseId} with new end time: ${newPhaseData.date}`,
      );
    }

    return newJobId;
  }

  async handlePhaseTransition(message: PhaseTransitionPayload): Promise<void> {
    this.logger.log(
      `Consumed phase transition event: ${JSON.stringify(message)}`,
    );

    if (!isActiveStatus(message.projectStatus)) {
      this.logger.log(
        `Ignoring phase transition for challenge ${message.challengeId} with status ${message.projectStatus}; only ACTIVE challenges are processed.`,
      );
      return;
    }

    try {
      const jobId = this.schedulerService.buildJobId(
        message.challengeId,
        message.phaseId,
      );
      const previous = this.schedulerService.getScheduledTransition(jobId);
      await this.schedulerService.advancePhase(message);
      this.logger.log(
        `Successfully processed ${message.state} event for phase ${message.phaseId} (challenge ${message.challengeId})`,
      );

      if (
        message.state === 'END' &&
        previous?.state === 'END' &&
        !previous.retryForDate &&
        previous === this.schedulerService.getScheduledTransition(jobId)
      ) {
        const canceled = await this.cancelPhaseTransition(
          message.challengeId,
          message.phaseId,
        );
        if (canceled) {
          this.logger.log(
            `Cleaned up job for phase ${message.phaseId} (challenge ${message.challengeId}) from registry after consuming event.`,
          );
        }
      }
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `Failed to advance phase ${message.phaseId} for challenge ${message.challengeId}: ${err.message}`,
        err.stack,
      );
      throw err;
    }
  }

  async handleNewChallenge(challenge: ChallengeUpdatePayload): Promise<void> {
    this.logger.log(
      `Handling new challenge creation: ${JSON.stringify(challenge)}`,
    );
    try {
      const challengeDetails = await this.challengeApiService.getChallengeById(
        challenge.id,
      );
      const hasTransitioned = hasTransitionedToActive(
        null,
        challengeDetails.status,
      );

      if (hasTransitioned) {
        this.logger.log(
          `[REVIEW OPPORTUNITIES] Detected transition to ACTIVE for new challenge ${challenge.id}; review opportunity creation pending.`,
        );
        await this.createReviewOpportunitiesForChallenge(challengeDetails);
      }

      if (!isActiveStatus(challengeDetails.status)) {
        this.logger.log(
          `Skipping challenge ${challenge.id} with status ${challengeDetails.status}; only ACTIVE challenges are processed.`,
        );
        return;
      }

      if (!challengeDetails.phases) {
        this.logger.warn(
          `Challenge ${challenge.id} has no phases to schedule.`,
        );
        return;
      }

      await this.scheduleRelevantPhases(challengeDetails, {
        operator: AutopilotOperator.SYSTEM_NEW_CHALLENGE,
        schedulePhase: (payload) => this.schedulePhaseTransition(payload),
        onNoPhases: () =>
          this.logger.log(
            `No phase needs to be scheduled for new challenge ${challenge.id}`,
          ),
        onMissingScheduleData: () =>
          this.logger.warn(
            `Unable to schedule any phases for new challenge ${challenge.id} due to missing schedule data.`,
          ),
        onSuccess: (summaries) =>
          this.logger.log(
            `Scheduled ${summaries.length} phase(s) for new challenge ${challenge.id}: ${summaries.join('; ')}`,
          ),
        onMissingDates: (phase, stateLabel) =>
          this.logger.warn(
            `Next phase ${phase.id} for new challenge ${challenge.id} has no scheduled ${stateLabel} date. Skipping.`,
          ),
      });

      this.updateCachedStatus(challenge.id, challengeDetails.status);
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `Error handling new challenge creation for id ${challenge.id}: ${err.message}`,
        err.stack,
      );
    }
  }

  async handleChallengeUpdate(message: ChallengeUpdatePayload): Promise<void> {
    this.logger.log(`Handling challenge update: ${JSON.stringify(message)}`);
    const previousStatus = this.getCachedStatus(message.id);

    try {
      let challengeDetails = await this.challengeApiService.getChallengeById(
        message.id,
      );
      const hasTransitioned = hasTransitionedToActive(
        previousStatus,
        challengeDetails.status,
      );

      if (hasTransitioned) {
        this.logger.log(
          `[REVIEW OPPORTUNITIES] Detected transition to ACTIVE for updated challenge ${message.id}; review opportunity creation pending.`,
        );
        await this.createReviewOpportunitiesForChallenge(challengeDetails);
      } else if (isActiveStatus(challengeDetails.status)) {
        this.logger.debug(
          `[REVIEW OPPORTUNITIES] Challenge ${message.id} already ACTIVE; ensuring review opportunities exist.`,
        );
        await this.createReviewOpportunitiesForChallenge(challengeDetails);
      }

      this.triggerFinanceGenerationForPayableStatus(
        message.id,
        previousStatus,
        challengeDetails.status,
      );
      this.triggerChallengePointsSyncForPayableStatus(
        challengeDetails,
        previousStatus,
      );

      if (!isActiveStatus(challengeDetails.status)) {
        this.updateCachedStatus(message.id, challengeDetails.status);
        this.logger.log(
          `Skipping challenge ${message.id} update with status ${challengeDetails.status}; only ACTIVE challenges are processed.`,
        );
        return;
      }

      const immediateClosures =
        await this.processPastDueOpenPhases(challengeDetails);

      if (immediateClosures > 0) {
        this.logger.log(
          `Processed ${immediateClosures} overdue phase(s) immediately for challenge ${message.id}; refreshing challenge snapshot before rescheduling.`,
        );

        challengeDetails = await this.challengeApiService.getChallengeById(
          message.id,
        );
        if (challengeDetails.status !== previousStatus) {
          this.updateCachedStatus(message.id, challengeDetails.status);
        }

        if (!isActiveStatus(challengeDetails.status)) {
          this.triggerFinanceGenerationForPayableStatus(
            message.id,
            previousStatus,
            challengeDetails.status,
          );
          this.triggerChallengePointsSyncForPayableStatus(
            challengeDetails,
            previousStatus,
          );
          this.updateCachedStatus(message.id, challengeDetails.status);
          this.logger.log(
            `Skipping challenge ${message.id} update after immediate processing; status is now ${challengeDetails.status}.`,
          );
          return;
        }
      }

      if (
        await this.schedulerService.reconcileClosedSubmission(challengeDetails)
      ) {
        const recoveredChallenge =
          await this.challengeApiService.getChallengeById(message.id);
        this.updateCachedStatus(message.id, recoveredChallenge.status);
        return;
      }

      const reviewClosures = await this.closeReadyReviewPhases(
        challengeDetails,
        message.operator,
      );

      if (reviewClosures > 0) {
        this.logger.log(
          `Attempted closure of ${reviewClosures} ready review phase(s) for challenge ${message.id}; refreshing challenge snapshot before rescheduling.`,
        );

        challengeDetails = await this.challengeApiService.getChallengeById(
          message.id,
        );

        if (!isActiveStatus(challengeDetails.status)) {
          this.triggerFinanceGenerationForPayableStatus(
            message.id,
            previousStatus,
            challengeDetails.status,
          );
          this.triggerChallengePointsSyncForPayableStatus(
            challengeDetails,
            previousStatus,
          );
          this.updateCachedStatus(message.id, challengeDetails.status);
          this.logger.log(
            `Skipping challenge ${message.id} update after review closure; status is now ${challengeDetails.status}.`,
          );
          return;
        }
      }

      if (!challengeDetails.phases) {
        this.logger.warn(
          `Updated challenge ${message.id} has no phases to process.`,
        );
        return;
      }

      await this.scheduleRelevantPhases(challengeDetails, {
        operator: message.operator,
        schedulePhase: (payload) =>
          this.reschedulePhaseTransition(challengeDetails.id, payload),
        onNoPhases: () =>
          this.logger.log(
            `No phase needs to be rescheduled for updated challenge ${message.id}`,
          ),
        onMissingScheduleData: () =>
          this.logger.warn(
            `Unable to reschedule any phases for updated challenge ${message.id} due to missing schedule data.`,
          ),
        onSuccess: (summaries) =>
          this.logger.log(
            `Rescheduled ${summaries.length} phase(s) for updated challenge ${message.id}: ${summaries.join('; ')}`,
          ),
        onMissingDates: (phase, stateLabel) =>
          this.logger.warn(
            `Next phase ${phase.id} for updated challenge ${message.id} has no scheduled ${stateLabel} date. Skipping.`,
          ),
      });

      const openPhasesRequiringScorecards = (
        challengeDetails.phases ?? []
      ).filter(
        (phase) =>
          phase.isOpen === true &&
          (SCREENING_PHASE_NAMES.has(phase.name) ||
            REVIEW_PHASE_NAMES.has(phase.name) ||
            APPROVAL_PHASE_NAMES.has(phase.name)),
      );

      if (openPhasesRequiringScorecards.length > 0) {
        this.pruneOpenPhaseProcessingState(
          challengeDetails.id,
          openPhasesRequiringScorecards,
        );

        const phaseNames = openPhasesRequiringScorecards
          .map((phase) => phase.name)
          .join(', ');
        this.logger.log(
          `[MANUAL PHASE DETECTION] Detected ${openPhasesRequiringScorecards.length} open phase(s) requiring scorecards for challenge ${challengeDetails.id}: ${phaseNames}`,
        );

        let processedCount = 0;
        for (const phase of openPhasesRequiringScorecards) {
          const phaseKey = this.buildOpenPhaseProcessingKey(
            challengeDetails.id,
            phase.id,
          );
          const phaseFingerprint = this.buildOpenPhaseFingerprint(phase);
          const lastProcessedFingerprint =
            this.processedOpenPhaseFingerprints.get(phaseKey);

          if (lastProcessedFingerprint === phaseFingerprint) {
            this.logger.debug(
              `[MANUAL PHASE DETECTION] Skipping unchanged open phase ${phase.id} (${phase.name}) for challenge ${challengeDetails.id}; already processed for current phase-open fingerprint.`,
            );
            continue;
          }

          try {
            this.logger.log(
              `[MANUAL PHASE DETECTION] Processing open phase ${phase.id} (${phase.name}) for challenge ${challengeDetails.id}`,
            );

            const targetScorecardId = this.resolveScorecardIdForOpenPhase(
              challengeDetails,
              phase,
            );

            if (targetScorecardId) {
              await this.updatePendingReviewScorecards(
                challengeDetails.id,
                phase,
                targetScorecardId,
              );
            } else {
              this.logger.debug(
                `[MANUAL PHASE DETECTION] No scorecard detected for open phase ${phase.id} (${phase.name}) on challenge ${challengeDetails.id}; skipping pending review updates.`,
              );
            }

            await this.phaseReviewService.handlePhaseOpenedForChallenge(
              challengeDetails,
              phase.id,
            );
            if (phase.name === ITERATIVE_REVIEW_PHASE_NAME) {
              await this.first2FinishService.handleIterativePhaseOpened(
                challengeDetails.id,
                phase.id,
              );
            }
            this.processedOpenPhaseFingerprints.set(phaseKey, phaseFingerprint);
            processedCount += 1;
            this.logger.log(
              `[MANUAL PHASE DETECTION] Successfully processed open phase ${phase.id} (${phase.name}) for challenge ${challengeDetails.id}`,
            );
          } catch (error) {
            const err = error as Error;
            this.logger.error(
              `[MANUAL PHASE DETECTION] Failed to process open phase ${phase.id} (${phase.name}) for challenge ${challengeDetails.id}: ${err.message}`,
              err.stack,
            );
          }
        }

        this.logger.log(
          `[MANUAL PHASE DETECTION] Completed processing for ${processedCount} open phase(s) requiring scorecards on challenge ${challengeDetails.id}`,
        );
      } else {
        this.logger.debug(
          `[MANUAL PHASE DETECTION] No open phases requiring scorecards found for challenge ${challengeDetails.id}`,
        );
      }

      try {
        await this.schedulerService.evaluateManualPhaseCompletion(
          challengeDetails,
        );
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[MANUAL COMPLETION] Failed to evaluate manual completion for challenge ${challengeDetails.id}: ${err.message}`,
          err.stack,
        );
      }

      this.updateCachedStatus(message.id, challengeDetails.status);
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `Error handling challenge update: ${err.message}`,
        err.stack,
      );
    }
  }

  private isPayableChallengeStatus(status?: string): boolean {
    if (!status) {
      return false;
    }

    return PhaseScheduleManager.PAYABLE_CHALLENGE_STATUSES.has(
      status.toUpperCase(),
    );
  }

  private triggerFinanceGenerationForPayableStatus(
    challengeId: string,
    previousStatus: string | null,
    currentStatus: string,
  ): void {
    if (!this.isPayableChallengeStatus(currentStatus)) {
      return;
    }

    if (
      previousStatus &&
      previousStatus.toUpperCase() === currentStatus.toUpperCase()
    ) {
      return;
    }

    this.logger.log(
      `[FINANCE] Challenge ${challengeId} transitioned to ${currentStatus}; triggering payment generation.`,
    );
    void this.financeApiService.generateChallengePayments(challengeId);
  }

  /**
   * Starts member-api challenge-point synchronization when a points challenge becomes completed.
   * @param challenge Challenge snapshot containing status, prizes, and winners.
   * @param previousStatus Last cached challenge status, if known.
   * @returns Nothing. The outbound call is started without blocking update handling.
   * @throws Never. Errors are logged and swallowed so update handling remains idempotent.
   */
  private triggerChallengePointsSyncForPayableStatus(
    challenge: IChallenge,
    previousStatus: string | null,
  ): void {
    const currentStatus = challenge.status?.toUpperCase();
    if (currentStatus !== ChallengeStatusEnum.COMPLETED) {
      return;
    }

    if (previousStatus && previousStatus.toUpperCase() === currentStatus) {
      return;
    }

    if (!this.memberApiService || !hasPointPlacementPrizes(challenge)) {
      return;
    }

    try {
      const placementWinners = (challenge.winners ?? []).filter(
        (winner) =>
          winner.type === undefined ||
          winner.type === PrizeSetTypeEnum.PLACEMENT,
      );
      const points = buildChallengePointAwards(challenge, placementWinners);
      void this.memberApiService.syncChallengePoints(
        challenge.id,
        challenge.name,
        points,
      );
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[POINTS] Failed to trigger challenge points sync for challenge ${challenge.id}: ${err.message}`,
        err.stack,
      );
    }
  }

  private buildOpenPhaseProcessingKey(
    challengeId: string,
    phaseId: string,
  ): string {
    return `${challengeId}|${phaseId}`;
  }

  private buildOpenPhaseFingerprint(phase: IPhase): string {
    const effectiveStart = phase.actualStartDate ?? phase.scheduledStartDate;
    const effectiveEnd = phase.actualEndDate ?? 'OPEN';
    return `${phase.name}|${phase.phaseId}|${phase.isOpen ? 'OPEN' : 'CLOSED'}|${effectiveStart ?? 'UNKNOWN'}|${effectiveEnd}`;
  }

  private pruneOpenPhaseProcessingState(
    challengeId: string,
    openPhases: IPhase[],
  ): void {
    const activeKeys = new Set(
      openPhases.map((phase) =>
        this.buildOpenPhaseProcessingKey(challengeId, phase.id),
      ),
    );

    for (const key of this.processedOpenPhaseFingerprints.keys()) {
      if (!key.startsWith(`${challengeId}|`)) {
        continue;
      }

      if (!activeKeys.has(key)) {
        this.processedOpenPhaseFingerprints.delete(key);
      }
    }
  }

  private async createReviewOpportunitiesForChallenge(
    challenge: IChallenge,
  ): Promise<void> {
    await this.dbLogger.logAction('review.opportunities.evaluate', {
      status: 'INFO',
      source: PhaseScheduleManager.name,
      challengeId: challenge.id,
      details: {
        reviewerCount: challenge.reviewers?.length ?? 0,
        status: challenge.status,
      },
    });

    const reviewers = (challenge.reviewers ?? []).filter(
      (reviewer) =>
        reviewer.shouldOpenOpportunity !== false &&
        reviewer.isMemberReview !== false,
    );

    if (!reviewers.length) {
      this.logger.log(
        `[REVIEW OPPORTUNITIES] No eligible reviewer configs for challenge ${challenge.id}; skipping opportunity creation.`,
      );
      await this.dbLogger.logAction('review.opportunities.evaluate', {
        status: 'INFO',
        source: PhaseScheduleManager.name,
        challengeId: challenge.id,
        details: { note: 'No eligible reviewer configs' },
      });
      return;
    }

    let existingTypes = new Set<string>();
    try {
      const existing =
        await this.reviewApiService.getReviewOpportunitiesByChallengeId(
          challenge.id,
        );

      if (Array.isArray(existing)) {
        existingTypes = new Set(
          existing
            .map((item) => {
              if (!item || typeof item !== 'object') {
                return '';
              }

              const type = (item as { type?: unknown }).type;
              return typeof type === 'string' ? type.trim().toUpperCase() : '';
            })
            .filter((type) => type.length > 0),
        );
      }
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[REVIEW OPPORTUNITIES] Failed to fetch existing opportunities for challenge ${challenge.id}: ${err.message}`,
        err.stack,
      );
      // Continue to attempt creation to avoid silently skipping
    }

    const firstPlacePrize = this.getFirstPlacePrize(challenge);
    let createdCount = 0;

    for (const reviewer of reviewers) {
      const phase = this.findPhaseForReviewer(challenge, reviewer);
      const type = this.resolveReviewOpportunityType(reviewer, phase);

      if (!phase) {
        this.logger.warn(
          `[REVIEW OPPORTUNITIES] Unable to locate phase for reviewer ${reviewer.id} on challenge ${challenge.id}; skipping opportunity creation for type ${type}.`,
        );
        continue;
      }

      if (existingTypes.has(type)) {
        this.logger.log(
          `[REVIEW OPPORTUNITIES] Opportunity of type ${type} already exists for challenge ${challenge.id}; skipping duplicate creation.`,
        );
        continue;
      }

      const startDate =
        phase.scheduledStartDate || phase.actualStartDate || null;
      const duration = this.resolvePhaseDuration(phase);

      if (!startDate || duration <= 0) {
        this.logger.warn(
          `[REVIEW OPPORTUNITIES] Missing start date or duration for phase ${phase.id} on challenge ${challenge.id}; skipping opportunity creation for type ${type}.`,
        );
        continue;
      }

      const payment = this.computeReviewPayment(
        firstPlacePrize,
        reviewer,
        challenge.id,
        type,
      );

      if (!payment) {
        continue;
      }

      const openPositions = Math.max(reviewer.memberReviewerCount ?? 1, 1);

      const payload = {
        challengeId: challenge.id,
        type,
        openPositions,
        startDate,
        duration,
        basePayment: payment.basePayment,
        incrementalPayment: payment.incrementalPayment,
      };

      this.logger.log(
        `[REVIEW OPPORTUNITIES] Creating opportunity for challenge ${challenge.id} (type ${type}, positions ${openPositions}, start ${startDate}, duration ${duration}, base ${payment.basePayment}, incremental ${payment.incrementalPayment}).`,
      );
      await this.dbLogger.logAction('review.opportunities.create', {
        status: 'INFO',
        source: PhaseScheduleManager.name,
        challengeId: challenge.id,
        details: payload,
      });

      const result =
        await this.reviewApiService.createReviewOpportunity(payload);
      if (result) {
        createdCount += 1;
      } else {
        this.logger.warn(
          `[REVIEW OPPORTUNITIES] Review API did not confirm creation for challenge ${challenge.id} (type ${type}). Check logs for details.`,
        );
      }
    }

    if (createdCount > 0) {
      this.logger.log(
        `[REVIEW OPPORTUNITIES] Created ${createdCount} opportunity(ies) for challenge ${challenge.id}.`,
      );
    } else {
      this.logger.log(
        `[REVIEW OPPORTUNITIES] No review opportunities created for challenge ${challenge.id}.`,
      );
    }
  }

  private findPhaseForReviewer(
    challenge: IChallenge,
    reviewer: IChallengeReviewer,
  ): IPhase | undefined {
    if (!reviewer.phaseId) {
      return undefined;
    }

    return (challenge.phases ?? []).find(
      (phase) => phase.phaseId === reviewer.phaseId,
    );
  }

  /**
   * Resolve the review opportunity type for a reviewer configuration.
   * Falls back to the linked phase so legacy/manual F2F reviewer configs
   * without an explicit type still open iterative review opportunities.
   *
   * @param reviewer reviewer configuration from challenge-api
   * @param phase matched challenge phase for the reviewer, if any
   * @returns normalized review opportunity type for review-api
   */
  private resolveReviewOpportunityType(
    reviewer: IChallengeReviewer,
    phase?: IPhase,
  ): string {
    const explicitType = reviewer.type?.toString().trim().toUpperCase();

    if (explicitType) {
      return explicitType;
    }

    if (
      phase?.name?.toString().trim().toUpperCase() ===
      ITERATIVE_REVIEW_PHASE_NAME.toUpperCase()
    ) {
      return 'ITERATIVE_REVIEW';
    }

    return 'REGULAR_REVIEW';
  }

  private resolvePhaseDuration(phase: IPhase): number {
    if (Number.isFinite(phase.duration) && phase.duration > 0) {
      return phase.duration;
    }

    const start = phase.scheduledStartDate || phase.actualStartDate;
    const end = phase.scheduledEndDate || phase.actualEndDate;

    if (!start || !end) {
      return 0;
    }

    const startTime = new Date(start).getTime();
    const endTime = new Date(end).getTime();

    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
      return 0;
    }

    const diffMs = endTime - startTime;
    return diffMs > 0 ? Math.floor(diffMs / 1000) : 0;
  }

  private getFirstPlacePrize(challenge: IChallenge): number {
    const placement = (challenge.prizeSets ?? []).find(
      (set) => set.type === 'PLACEMENT',
    );

    const firstPrize = placement?.prizes?.[0]?.value;
    const normalized = Number(firstPrize);

    return Number.isFinite(normalized) && normalized > 0 ? normalized : 0;
  }

  private computeReviewPayment(
    firstPlacePrize: number,
    reviewer: IChallengeReviewer,
    challengeId: string,
    type: string,
  ): { basePayment: number; incrementalPayment: number } | null {
    const fixedAmount = Math.max(Number(reviewer.fixedAmount ?? 0), 0);
    const baseCoefficient = Math.max(Number(reviewer.baseCoefficient ?? 0), 0);
    const incrementalCoefficient = Math.max(
      Number(reviewer.incrementalCoefficient ?? 0),
      0,
    );

    const basePayment = fixedAmount + baseCoefficient * firstPlacePrize;
    let incrementalPayment = incrementalCoefficient * firstPlacePrize;

    if (incrementalPayment <= 0 && basePayment > 0) {
      incrementalPayment = basePayment;
    }

    if (basePayment <= 0 || incrementalPayment <= 0) {
      this.logger.warn(
        `[REVIEW OPPORTUNITIES] Computed non-positive payment (base ${basePayment}, incremental ${incrementalPayment}) for reviewer ${reviewer.id} (type ${type}) on challenge ${challengeId}; skipping opportunity creation.`,
      );
      return null;
    }

    return { basePayment, incrementalPayment };
  }

  private resolveScorecardIdForOpenPhase(
    challenge: IChallenge,
    phase: IPhase,
  ): string | null {
    if (
      isMarathonMatchChallenge(challenge.type) &&
      REVIEW_PHASE_NAMES.has(phase.name)
    ) {
      this.logger.debug(
        `Skipping reviewer-config scorecard updates for Marathon Match review phase ${phase.id} on challenge ${challenge.id}; system reviews use the Marathon Match config scorecard.`,
      );
      return null;
    }

    const phaseTemplateId = phase.phaseId;
    if (!phaseTemplateId) {
      return null;
    }

    if (SCREENING_PHASE_NAMES.has(phase.name)) {
      const configs = getReviewerConfigsForPhase(
        challenge.reviewers,
        phaseTemplateId,
      ).filter((config) => Boolean(config.scorecardId));

      if (!configs.length) {
        this.logger.debug(
          `No screening reviewer configs with scorecards found for challenge ${challenge.id}, phase ${phase.id}`,
        );
        return null;
      }

      const uniqueScorecards = Array.from(
        new Set(
          configs
            .map((config) => config.scorecardId)
            .filter((id): id is string => Boolean(id)),
        ),
      );

      if (uniqueScorecards.length > 1) {
        this.logger.warn(
          `Multiple screening scorecard IDs detected for challenge ${challenge.id}, phase ${phase.id}. Using ${uniqueScorecards[0]} for pending review updates.`,
        );
      }

      return uniqueScorecards[0] ?? null;
    }

    const reviewerConfigs = getMemberReviewerConfigs(
      challenge.reviewers,
      phaseTemplateId,
    ).filter((config) => Boolean(config.scorecardId));

    if (!reviewerConfigs.length) {
      this.logger.debug(
        `No member reviewer configs with scorecards found for challenge ${challenge.id}, phase ${phase.id}`,
      );
      return null;
    }

    const scorecardId = selectScorecardId(
      reviewerConfigs,
      () =>
        this.logger.warn(
          `Member reviewer configs missing scorecard IDs for challenge ${challenge.id}, phase ${phase.id}`,
        ),
      (choices) =>
        this.logger.warn(
          `Multiple scorecard IDs detected for challenge ${challenge.id}, phase ${phase.id}. Using ${choices[0]} for pending review updates.`,
        ),
    );

    return scorecardId ?? null;
  }

  private async updatePendingReviewScorecards(
    challengeId: string,
    phase: IPhase,
    scorecardId: string,
  ): Promise<void> {
    try {
      const updated = await this.reviewService.updatePendingReviewScorecards(
        challengeId,
        phase.id,
        scorecardId,
      );

      if (updated > 0) {
        this.logger.log(
          `[MANUAL PHASE DETECTION] Updated ${updated} pending review(s) for challenge ${challengeId}, phase ${phase.id} to scorecard ${scorecardId}`,
        );
      } else {
        this.logger.debug(
          `[MANUAL PHASE DETECTION] No pending reviews required scorecard updates for challenge ${challengeId}, phase ${phase.id}`,
        );
      }
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[MANUAL PHASE DETECTION] Failed to update pending reviews for challenge ${challengeId}, phase ${phase.id} to scorecard ${scorecardId}: ${err.message}`,
        err.stack,
      );
    }
  }

  async processPhaseChain(
    challengeId: string,
    projectId: number,
    projectStatus: string,
    nextPhases: IPhase[],
  ): Promise<void> {
    await this.openAndScheduleNextPhases(
      challengeId,
      projectId,
      projectStatus,
      nextPhases,
    );
  }

  async cancelAllPhasesForChallenge(challengeId: string): Promise<void> {
    const jobIds = this.schedulerService
      .getAllScheduledTransitions()
      .filter((jobId) => jobId.startsWith(`${challengeId}|`));

    for (const jobId of jobIds) {
      const [, phaseId] = jobId.split('|');
      if (phaseId) {
        await this.cancelPhaseTransition(challengeId, phaseId);
      }
    }
  }

  private getCachedStatus(challengeId: string): string | null {
    return this.challengeStatusCache.get(challengeId) ?? null;
  }

  private updateCachedStatus(challengeId: string, status: string): void {
    this.challengeStatusCache.set(challengeId, status);
  }

  private hasPendingEndRetry(challengeId: string, phase: IPhase): boolean {
    const jobId = this.schedulerService.buildJobId(challengeId, phase.id);
    const scheduled = this.schedulerService.getScheduledTransition(jobId);
    return hasPendingPhaseRetry(scheduled, 'END', phase.scheduledEndDate);
  }

  private async processPastDueOpenPhases(
    challenge: IChallenge,
  ): Promise<number> {
    const now = Date.now();

    const overduePhases = (challenge.phases ?? [])
      .filter((phase) => {
        if (!phase.isOpen || !phase.scheduledEndDate) {
          return false;
        }

        if (!this.shouldImmediatelyProcessOverduePhase(phase.name)) {
          return false;
        }

        const scheduledEndTime = new Date(phase.scheduledEndDate).getTime();

        if (Number.isNaN(scheduledEndTime)) {
          return false;
        }

        if (scheduledEndTime >= now) {
          return false;
        }

        const ageMs = now - scheduledEndTime;
        if (ageMs < PhaseScheduleManager.OVERDUE_PHASE_GRACE_PERIOD_MS) {
          this.logger.debug(
            `Skipping immediate closure for phase ${phase.name} (${phase.id}) on challenge ${challenge.id}; overdue by ${ageMs} ms which is inside the ${PhaseScheduleManager.OVERDUE_PHASE_GRACE_PERIOD_MS} ms grace period.`,
          );
          return false;
        }

        return true;
      })
      .sort(
        (a, b) =>
          new Date(a.scheduledEndDate).getTime() -
          new Date(b.scheduledEndDate).getTime(),
      );

    if (overduePhases.length === 0) {
      return 0;
    }

    this.logger.log(
      `Detected ${overduePhases.length} open phase(s) with scheduled end in the past for challenge ${challenge.id}; attempting immediate processing.`,
    );

    let processedCount = 0;

    for (const phase of overduePhases) {
      try {
        const jobId = this.schedulerService.buildJobId(challenge.id, phase.id);

        const scheduled = this.schedulerService.getScheduledTransition(jobId);
        if (hasPendingPhaseRetry(scheduled, 'END', phase.scheduledEndDate)) {
          continue;
        }
        if (scheduled) {
          const canceled =
            await this.schedulerService.cancelScheduledTransition(jobId);

          if (canceled) {
            this.logger.log(
              `Canceled outdated schedule ${jobId} before immediate close for challenge ${challenge.id}.`,
            );
          }
        }

        const payload: PhaseTransitionPayload = {
          projectId: challenge.projectId,
          challengeId: challenge.id,
          phaseId: phase.id,
          phaseTypeName: phase.name,
          state: 'END',
          operator: AutopilotOperator.SYSTEM_SYNC,
          projectStatus: challenge.status,
          date: new Date().toISOString(),
        };

        this.logger.log(
          `Attempting immediate closure for overdue phase ${phase.name} (${phase.id}) on challenge ${challenge.id}.`,
        );

        try {
          const latestPhase = await this.challengeApiService.getPhaseDetails(
            challenge.id,
            phase.id,
          );

          if (!latestPhase) {
            this.logger.warn(
              `Skipping overdue closure for phase ${phase.id} on challenge ${challenge.id}; phase details could not be retrieved.`,
            );
            continue;
          }

          if (!latestPhase.isOpen || latestPhase.actualEndDate) {
            this.logger.debug(
              `Skipping overdue closure for phase ${phase.name} (${phase.id}) on challenge ${challenge.id}; latest snapshot indicates it is no longer open.`,
            );
            continue;
          }
        } catch (error) {
          const err = error as Error;
          this.logger.error(
            `Unable to verify latest status for phase ${phase.id} on challenge ${challenge.id} before overdue closure: ${err.message}`,
            err.stack,
          );
          continue;
        }

        await this.schedulerService.advancePhase(payload);
        processedCount += 1;
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `Failed immediate processing for phase ${phase.id} on challenge ${challenge.id}: ${err.message}`,
          err.stack,
        );
      }
    }

    return processedCount;
  }

  private shouldImmediatelyProcessOverduePhase(
    phaseName?: string | null,
  ): boolean {
    const normalized = phaseName?.trim();
    if (!normalized) {
      return false;
    }

    return (
      normalized === REGISTRATION_PHASE_NAME ||
      normalized === SUBMISSION_PHASE_NAME ||
      normalized === CHECKPOINT_SUBMISSION_PHASE_NAME ||
      this.appealsPhaseNames.has(normalized)
    );
  }

  private async scheduleRelevantPhases(
    challenge: IChallenge,
    context: {
      operator: AutopilotOperator | string | undefined;
      schedulePhase: (payload: PhaseTransitionPayload) => Promise<unknown>;
      onNoPhases: () => void;
      onSuccess: (summaries: string[]) => void;
      onMissingScheduleData: () => void;
      onMissingDates: (phase: IPhase, stateLabel: 'start' | 'end') => void;
    },
  ): Promise<void> {
    const phasesToSchedule = this.findPhasesToSchedule(challenge.phases ?? []);

    if (phasesToSchedule.length === 0) {
      context.onNoPhases();
      return;
    }

    const now = new Date();
    const summaries: string[] = [];

    for (const nextPhase of phasesToSchedule) {
      const shouldOpen =
        !nextPhase.isOpen &&
        !nextPhase.actualEndDate &&
        nextPhase.scheduledStartDate &&
        new Date(nextPhase.scheduledStartDate).getTime() <= now.getTime();

      const state = shouldOpen ? 'START' : 'END';
      const scheduleDate = shouldOpen
        ? nextPhase.scheduledStartDate
        : nextPhase.scheduledEndDate;

      if (!scheduleDate) {
        context.onMissingDates(nextPhase, shouldOpen ? 'start' : 'end');
        continue;
      }

      const payload: PhaseTransitionPayload = {
        projectId: challenge.projectId,
        challengeId: challenge.id,
        phaseId: nextPhase.id,
        phaseTypeName: nextPhase.name,
        state,
        operator: context.operator ?? AutopilotOperator.SYSTEM,
        projectStatus: challenge.status,
        date: scheduleDate,
      };

      await context.schedulePhase(payload);
      summaries.push(
        `${nextPhase.name} (${nextPhase.id}) -> ${state} @ ${scheduleDate}`,
      );
    }

    if (summaries.length === 0) {
      context.onMissingScheduleData();
      return;
    }

    context.onSuccess(summaries);
  }

  getActiveSchedulesSnapshot(): Map<string, string> {
    const snapshot = new Map<string, string>();
    const scheduledJobs = this.schedulerService.getAllScheduledTransitions();

    for (const jobId of scheduledJobs) {
      const [challengeId, phaseId] = jobId.split('|');
      if (challengeId && phaseId) {
        snapshot.set(`${challengeId}:${phaseId}`, jobId);
      }
    }

    return snapshot;
  }

  private findPhasesToSchedule(phases: IPhase[]): IPhase[] {
    const now = new Date();

    const phasesToOpen = phases
      .filter((phase) => {
        if (phase.isOpen || phase.actualEndDate) {
          return false;
        }

        const startTime = new Date(phase.scheduledStartDate);
        if (startTime > now) {
          return false;
        }

        if (!phase.predecessor) {
          return true;
        }

        const predecessor = phases.find(
          (p) => p.phaseId === phase.predecessor || p.id === phase.predecessor,
        );

        return Boolean(predecessor?.actualEndDate);
      })
      .sort(
        (a, b) =>
          new Date(a.scheduledStartDate).getTime() -
          new Date(b.scheduledStartDate).getTime(),
      );

    if (phasesToOpen.length > 0) {
      return phasesToOpen;
    }

    const openPhases = phases
      .filter((phase) => phase.isOpen)
      .sort(
        (a, b) =>
          new Date(a.scheduledEndDate).getTime() -
          new Date(b.scheduledEndDate).getTime(),
      );

    if (openPhases.length > 0) {
      return openPhases;
    }

    const futurePhases = phases.filter(
      (phase) =>
        !phase.actualStartDate &&
        !phase.actualEndDate &&
        phase.scheduledStartDate &&
        new Date(phase.scheduledStartDate) > now,
    );

    const readyPhases = futurePhases.filter((phase) => {
      if (!phase.predecessor) {
        return true;
      }

      const predecessor = phases.find(
        (p) => p.phaseId === phase.predecessor || p.id === phase.predecessor,
      );

      return Boolean(predecessor?.actualEndDate);
    });

    if (readyPhases.length === 0) {
      return [];
    }

    const sortedReady = readyPhases.sort(
      (a, b) =>
        new Date(a.scheduledStartDate).getTime() -
        new Date(b.scheduledStartDate).getTime(),
    );

    const earliest = new Date(sortedReady[0].scheduledStartDate).getTime();

    return sortedReady.filter(
      (phase) => new Date(phase.scheduledStartDate).getTime() === earliest,
    );
  }

  private async openAndScheduleNextPhases(
    challengeId: string,
    projectId: number,
    projectStatus: string,
    nextPhases: IPhase[],
  ): Promise<void> {
    if (!isActiveStatus(projectStatus)) {
      this.logger.log(
        `[PHASE CHAIN] Challenge ${challengeId} is not ACTIVE (status: ${projectStatus}), skipping phase chain processing.`,
      );
      return;
    }

    if (!nextPhases || nextPhases.length === 0) {
      this.logger.log(
        `[PHASE CHAIN] No next phases to open for challenge ${challengeId}`,
      );
      return;
    }

    this.logger.log(
      `[PHASE CHAIN] Opening and scheduling ${nextPhases.length} next phases for challenge ${challengeId}`,
    );

    let processedCount = 0;
    let deferredCount = 0;

    for (const nextPhase of nextPhases) {
      const openPhaseCallback = async () =>
        await this.openPhaseAndSchedule(
          challengeId,
          projectId,
          projectStatus,
          nextPhase,
        );

      try {
        const canOpenNow =
          await this.reviewAssignmentService.ensureAssignmentsOrSchedule(
            challengeId,
            nextPhase,
            openPhaseCallback,
          );

        if (!canOpenNow) {
          deferredCount++;
          continue;
        }

        const opened = await openPhaseCallback();
        if (opened) {
          processedCount++;
        }
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[PHASE CHAIN] Failed to open and schedule phase ${nextPhase.name} (${nextPhase.id}) for challenge ${challengeId}: ${err.message}`,
          err.stack,
        );
      }
    }

    const summaryParts = [
      `opened and scheduled ${processedCount} out of ${nextPhases.length}`,
    ];
    if (deferredCount > 0) {
      summaryParts.push(
        `deferred ${deferredCount} awaiting reviewer assignments`,
      );
    }

    this.logger.log(
      `[PHASE CHAIN] ${summaryParts.join(', ')} for challenge ${challengeId}`,
    );
  }

  private async openPhaseAndSchedule(
    challengeId: string,
    projectId: number,
    projectStatus: string,
    phase: IPhase,
  ): Promise<boolean> {
    if (!isActiveStatus(projectStatus)) {
      this.logger.log(
        `[PHASE CHAIN] Challenge ${challengeId} is not ACTIVE (status: ${projectStatus}); skipping phase ${phase.name} (${phase.id}).`,
      );
      return false;
    }

    const previousScheduledStart = phase.scheduledStartDate
      ? new Date(phase.scheduledStartDate).getTime()
      : null;

    this.logger.log(
      `[PHASE CHAIN] Opening phase ${phase.name} (${phase.id}) for challenge ${challengeId}`,
    );

    const useScheduler =
      this.isAppealsPhaseName(phase.name) ||
      this.isAiScreeningPhaseName(phase.name) ||
      this.isAiReviewPhaseName(phase.name);

    let updatedPhase: IPhase | null = phase;

    if (useScheduler) {
      try {
        await this.schedulerService.advancePhase({
          projectId,
          challengeId,
          phaseId: phase.id,
          phaseTypeName: phase.name,
          state: 'START',
          operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
          projectStatus,
          date: new Date().toISOString(),
        });
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[PHASE CHAIN] Failed to open phase ${phase.name} (${phase.id}) for challenge ${challengeId}: ${err.message}`,
          err.stack,
        );
        return false;
      }

      try {
        updatedPhase = await this.challengeApiService.getPhaseDetails(
          challengeId,
          phase.id,
        );
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[PHASE CHAIN] Failed to fetch phase details after opening phase ${phase.name} (${phase.id}) for challenge ${challengeId}: ${err.message}`,
          err.stack,
        );
        return false;
      }

      if (!updatedPhase || !updatedPhase.isOpen) {
        this.logger.log(
          `[PHASE CHAIN] Phase ${phase.name} (${phase.id}) for challenge ${challengeId} is no longer open after scheduler-managed open; skipping scheduling.`,
        );
        return true;
      }

      this.reviewAssignmentService.clearPolling(challengeId, phase.id);

      this.logger.log(
        `[PHASE CHAIN] Successfully opened phase ${phase.name} (${phase.id}) for challenge ${challengeId}`,
      );
    } else {
      const openResult = await this.challengeApiService.advancePhase(
        challengeId,
        phase.id,
        'open',
      );

      if (!openResult.success) {
        this.logger.error(
          `[PHASE CHAIN] Failed to open phase ${phase.name} (${phase.id}) for challenge ${challengeId}: ${openResult.message}`,
        );
        return false;
      }

      this.reviewAssignmentService.clearPolling(challengeId, phase.id);

      this.logger.log(
        `[PHASE CHAIN] Successfully opened phase ${phase.name} (${phase.id}) for challenge ${challengeId}`,
      );

      // Create pending reviews for any review-related phases (Review, Screening, Approval).
      // PhaseReviewService will ignore non review phases.
      try {
        await this.phaseReviewService.handlePhaseOpened(challengeId, phase.id);
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[PHASE CHAIN] Failed to prepare review records for phase ${phase.name} (${phase.id}) on challenge ${challengeId}: ${err.message}`,
          err.stack,
        );
      }

      updatedPhase =
        openResult.updatedPhases?.find((p) => p.id === phase.id) || phase;
    }

    const updatedScheduledStart = updatedPhase.scheduledStartDate
      ? new Date(updatedPhase.scheduledStartDate).getTime()
      : null;

    if (
      this.isAppealsPhaseName(updatedPhase.name) &&
      previousScheduledStart !== updatedScheduledStart
    ) {
      try {
        await this.challengeApiService.rescheduleSuccessorPhases(
          challengeId,
          updatedPhase.id,
        );
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[PHASE CHAIN] Failed to reschedule successor phases after opening appeals ${updatedPhase.id} on challenge ${challengeId}: ${err.message}`,
          err.stack,
        );
      }
    }

    if (!updatedPhase.scheduledEndDate) {
      this.logger.warn(
        `[PHASE CHAIN] Opened phase ${phase.name} (${phase.id}) has no scheduled end date, skipping scheduling`,
      );
      return false;
    }

    if (this.isAppealsResponsePhaseName(updatedPhase.name)) {
      try {
        const totalAppeals =
          await this.reviewService.getTotalAppealCount(challengeId);

        if (totalAppeals === 0) {
          this.logger.log(
            `[APPEALS RESPONSE] No appeals detected for challenge ${challengeId}; closing phase ${updatedPhase.id} immediately after open.`,
          );

          const closePayload: PhaseTransitionPayload = {
            projectId,
            challengeId,
            phaseId: updatedPhase.id,
            phaseTypeName: updatedPhase.name,
            state: 'END',
            operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
            projectStatus,
            date: new Date().toISOString(),
          };

          await this.schedulerService.advancePhase(closePayload);
          return true;
        }
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[APPEALS RESPONSE] Unable to auto-close phase ${updatedPhase.id} for challenge ${challengeId}: ${err.message}`,
          err.stack,
        );
      }
    }

    if (this.isAiScreeningPhaseName(updatedPhase.name)) {
      let instantReviewEnabled = true;
      try {
        instantReviewEnabled =
          await this.reviewService.isInstantReviewEnabledForChallenge(
            challengeId,
          );
      } catch (error) {
        const err = error as Error;
        this.logger.error(
          `[AI SCREENING] Unable to determine instantReview readiness for challenge ${challengeId}, phase ${updatedPhase.id}: ${err.message}`,
          err.stack,
        );
      }

      if (!instantReviewEnabled) {
        this.logger.log(
          `[AI SCREENING] instantReview disabled for challenge ${challengeId}; preserving open phase ${updatedPhase.id} and scheduling closure normally at ${updatedPhase.scheduledEndDate}.`,
        );
      } else {
        try {
          const challenge =
            await this.challengeApiService.getChallengeById(challengeId);
          const aiWorkflowIds = this.getAiWorkflowIdsForChallenge(challenge);

          const inProgressAiWorkflows =
            await this.reviewService.getInProgressAiWorkflowRunCount(
              challengeId,
              aiWorkflowIds,
            );

          if (inProgressAiWorkflows === 0) {
            this.logger.log(
              `[AI SCREENING] No pending AI workflow runs for challenge ${challengeId}; closing phase ${updatedPhase.id} immediately after open.`,
            );

            const closePayload: PhaseTransitionPayload = {
              projectId,
              challengeId,
              phaseId: updatedPhase.id,
              phaseTypeName: updatedPhase.name,
              state: 'END',
              operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
              projectStatus,
              date: new Date().toISOString(),
            };

            await this.schedulerService.advancePhase(closePayload);
            return true;
          }
        } catch (error) {
          const err = error as Error;
          this.logger.error(
            `[AI SCREENING] Unable to evaluate pending AI workflow runs for challenge ${challengeId}, phase ${updatedPhase.id}: ${err.message}`,
            err.stack,
          );
        }
      }
    }

    const nextPhaseData: PhaseTransitionPayload = {
      projectId,
      challengeId,
      phaseId: updatedPhase.id,
      phaseTypeName: updatedPhase.name,
      state: 'END',
      operator: AutopilotOperator.SYSTEM_PHASE_CHAIN,
      projectStatus,
      date: updatedPhase.scheduledEndDate,
    };

    const scheduledJobId = await this.reschedulePhaseTransition(
      challengeId,
      nextPhaseData,
    );
    this.logger.log(
      `[PHASE CHAIN] Scheduled opened phase ${updatedPhase.name} (${updatedPhase.id}) for closure at ${updatedPhase.scheduledEndDate} with job ID: ${scheduledJobId}`,
    );
    return true;
  }

  // isActiveStatus utility now centralizes active-status checks

  private isAppealsResponsePhaseName(phaseName?: string | null): boolean {
    const normalized = phaseName?.trim();
    if (!normalized) {
      return false;
    }

    return this.appealsResponsePhaseNames.has(normalized);
  }

  private isAppealsPhaseName(phaseName?: string | null): boolean {
    const normalized = phaseName?.trim();
    if (!normalized) {
      return false;
    }

    return this.appealsPhaseNames.has(normalized);
  }

  private isAiScreeningPhaseName(phaseName?: string | null): boolean {
    return phaseName?.trim() === AI_SCREENING_PHASE_NAME;
  }

  private isAiReviewPhaseName(phaseName?: string | null): boolean {
    return phaseName?.trim() === AI_REVIEW_PHASE_NAME;
  }

  private getAiWorkflowIdsForChallenge(challenge: IChallenge): string[] {
    return Array.from(
      new Set(
        (challenge.reviewers ?? [])
          .map((reviewer) => reviewer.aiWorkflowId)
          .filter((workflowId): workflowId is string => Boolean(workflowId)),
      ),
    );
  }
}
