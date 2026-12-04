import { AutopilotOperator } from '../autopilot/interfaces/autopilot.interface';
import { SyncService } from './sync.service';

describe('SyncService', () => {
  let service: SyncService;
  let autopilotService: {
    schedulePhaseTransition: jest.Mock;
    reschedulePhaseTransition: jest.Mock;
    cancelPhaseTransition: jest.Mock;
    handleChallengeUpdate: jest.Mock;
  };
  let challengeApiService: {
    getAllActiveChallenges: jest.Mock;
  };
  let schedulerService: {
    getAllScheduledTransitionsWithData: jest.Mock;
    buildJobId: jest.Mock;
  };

  beforeEach(() => {
    autopilotService = {
      schedulePhaseTransition: jest.fn(),
      reschedulePhaseTransition: jest.fn(),
      cancelPhaseTransition: jest.fn(),
      handleChallengeUpdate: jest.fn().mockResolvedValue(undefined),
    };

    challengeApiService = {
      getAllActiveChallenges: jest.fn(),
    };

    schedulerService = {
      getAllScheduledTransitionsWithData: jest.fn().mockReturnValue(new Map()),
      buildJobId: jest
        .fn()
        .mockImplementation((challengeId: string, phaseId: string) => {
          return `${challengeId}|${phaseId}`;
        }),
    };

    service = new SyncService(
      autopilotService as any,
      challengeApiService as any,
      schedulerService as any,
    );
  });

  it('replays recent payable challenges through challenge update handling', async () => {
    const nowIso = new Date().toISOString();

    challengeApiService.getAllActiveChallenges.mockImplementation(
      ({ status }: { status?: string }) => {
        if (status === 'ACTIVE') {
          return [];
        }

        if (status === 'COMPLETED') {
          return [
            {
              id: 'completed-1',
              projectId: 1001,
              status: 'COMPLETED',
              updated: nowIso,
            },
          ];
        }

        if (status === 'CANCELLED_FAILED_REVIEW') {
          return [
            {
              id: 'cfr-1',
              projectId: 1002,
              status: 'CANCELLED_FAILED_REVIEW',
              updated: nowIso,
            },
          ];
        }

        return [];
      },
    );

    await service.synchronizeChallenges();

    expect(autopilotService.handleChallengeUpdate).toHaveBeenCalledTimes(2);
    expect(autopilotService.handleChallengeUpdate).toHaveBeenNthCalledWith(1, {
      id: 'completed-1',
      projectId: 1001,
      status: 'COMPLETED',
      operator: AutopilotOperator.SYSTEM_SYNC,
    });
    expect(autopilotService.handleChallengeUpdate).toHaveBeenNthCalledWith(2, {
      id: 'cfr-1',
      projectId: 1002,
      status: 'CANCELLED_FAILED_REVIEW',
      operator: AutopilotOperator.SYSTEM_SYNC,
    });
  });

  it('skips payable challenges outside the reconciliation lookback window', async () => {
    const staleIso = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();

    challengeApiService.getAllActiveChallenges.mockImplementation(
      ({ status }: { status?: string }) => {
        if (status === 'ACTIVE') {
          return [];
        }

        if (status === 'COMPLETED') {
          return [
            {
              id: 'completed-stale',
              projectId: 1003,
              status: 'COMPLETED',
              updated: staleIso,
            },
          ];
        }

        return [];
      },
    );

    await service.synchronizeChallenges();

    expect(autopilotService.handleChallengeUpdate).not.toHaveBeenCalled();
  });

  it('continues reconciliation when one payable status query fails', async () => {
    const nowIso = new Date().toISOString();

    challengeApiService.getAllActiveChallenges.mockImplementation(
      ({ status }: { status?: string }) => {
        if (status === 'ACTIVE') {
          return [];
        }

        if (status === 'COMPLETED') {
          throw new Error('temporary db issue');
        }

        if (status === 'CANCELLED_FAILED_REVIEW') {
          return [
            {
              id: 'cfr-replay',
              projectId: 1004,
              status: 'CANCELLED_FAILED_REVIEW',
              updated: nowIso,
            },
          ];
        }

        return [];
      },
    );

    await service.synchronizeChallenges();

    expect(autopilotService.handleChallengeUpdate).toHaveBeenCalledTimes(1);
    expect(autopilotService.handleChallengeUpdate).toHaveBeenCalledWith({
      id: 'cfr-replay',
      projectId: 1004,
      status: 'CANCELLED_FAILED_REVIEW',
      operator: AutopilotOperator.SYSTEM_SYNC,
    });
  });

  it.each([
    ['unchanged timeline', 'END', 0, false],
    ['edited overdue deadline', 'END', -60000, true],
    ['edited future deadline', 'END', 7200000, true],
    ['changed transition state', 'START', 0, true],
  ] as const)(
    'reconciles a deferred transition with a %s',
    async (_label, queuedState, editMs, shouldReschedule) => {
      const original = Date.now() - 600000;
      const future = new Date(Date.now() + 3600000).toISOString();
      schedulerService.getAllScheduledTransitionsWithData.mockReturnValue(
        new Map([
          [
            'challenge|phase',
            {
              state: queuedState,
              date: future,
              retryForDate: new Date(original).toISOString(),
            },
          ],
        ]),
      );
      const date = new Date(original + editMs).toISOString();
      challengeApiService.getAllActiveChallenges.mockImplementation(
        ({ status }) =>
          status === 'ACTIVE'
            ? [
                {
                  id: 'challenge',
                  status,
                  projectId: 1,
                  phases: [
                    {
                      id: 'phase',
                      name: 'Review',
                      isOpen: true,
                      scheduledEndDate: date,
                    },
                  ],
                },
              ]
            : [],
      );
      await service.synchronizeChallenges();
      expect(autopilotService.reschedulePhaseTransition).toHaveBeenCalledTimes(
        shouldReschedule ? 1 : 0,
      );
      expect(autopilotService.schedulePhaseTransition).not.toHaveBeenCalled();
      expect(autopilotService.cancelPhaseTransition).not.toHaveBeenCalled();
    },
  );

  it('matches scheduled jobs by BullMQ job ID and cancels obsolete job IDs safely', async () => {
    const challengeId = 'challenge-active';
    const phaseId = 'phase-active';
    const activeJobId = `${challengeId}|${phaseId}`;
    const obsoleteJobId = 'challenge-obsolete|phase-obsolete';
    const scheduledEndDate = '2026-03-31T09:42:04.567Z';

    schedulerService.getAllScheduledTransitionsWithData.mockReturnValue(
      new Map([
        [
          activeJobId,
          {
            date: scheduledEndDate,
            state: 'END',
          },
        ],
        [
          obsoleteJobId,
          {
            date: '2026-03-30T09:42:04.567Z',
            state: 'END',
          },
        ],
      ]),
    );

    challengeApiService.getAllActiveChallenges.mockImplementation(
      ({ status }: { status?: string }) => {
        if (status === 'ACTIVE') {
          return [
            {
              id: challengeId,
              projectId: 999,
              status: 'ACTIVE',
              phases: [
                {
                  id: phaseId,
                  name: 'Review',
                  isOpen: true,
                  actualEndDate: null,
                  scheduledEndDate,
                },
              ],
            },
          ];
        }

        return [];
      },
    );

    await service.synchronizeChallenges();

    expect(autopilotService.schedulePhaseTransition).not.toHaveBeenCalled();
    expect(autopilotService.reschedulePhaseTransition).not.toHaveBeenCalled();
    expect(autopilotService.cancelPhaseTransition).toHaveBeenCalledTimes(1);
    expect(autopilotService.cancelPhaseTransition).toHaveBeenCalledWith(
      'challenge-obsolete',
      'phase-obsolete',
    );
  });

  it('replays active challenges with open review phases through challenge update handling', async () => {
    const challengeId = 'challenge-open-review';
    const phaseId = 'phase-review';

    challengeApiService.getAllActiveChallenges.mockImplementation(
      ({ status }: { status?: string }) => {
        if (status === 'ACTIVE') {
          return [
            {
              id: challengeId,
              projectId: 1005,
              status: 'ACTIVE',
              phases: [
                {
                  id: phaseId,
                  name: 'Review',
                  isOpen: true,
                  actualEndDate: null,
                  scheduledEndDate: '2026-05-01T01:00:00.000Z',
                },
              ],
            },
          ];
        }

        return [];
      },
    );

    await service.synchronizeChallenges();

    expect(autopilotService.handleChallengeUpdate).toHaveBeenCalledWith({
      id: challengeId,
      projectId: 1005,
      status: 'ACTIVE',
      operator: AutopilotOperator.SYSTEM_SYNC,
    });
  });
});
