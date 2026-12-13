import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ApplicationInterviewsService } from './application-interviews.service.js';

@Injectable()
export class InterviewExpiryScheduler
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(InterviewExpiryScheduler.name);
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private isRunning = false;

  private readonly isEnabled: boolean;
  private readonly graceMinutes: number;

  constructor(private readonly interviewsService: ApplicationInterviewsService) {
    this.isEnabled =
      process.env.INTERVIEW_EXPIRY_CRON_ENABLED !== 'false' &&
      process.env.NODE_ENV !== 'test';
    const rawGrace = Number.parseInt(
      process.env.INTERVIEW_NO_SHOW_GRACE_MINUTES || '15',
      10,
    );
    this.graceMinutes =
      Number.isFinite(rawGrace) && rawGrace >= 0 ? rawGrace : 15;
  }

  onModuleInit() {
    if (!this.isEnabled) {
      return;
    }

    this.startupTimer = setTimeout(() => {
      void this.tick();
    }, 45_000);
    this.startupTimer.unref?.();

    this.intervalTimer = setInterval(
      () => {
        void this.tick();
      },
      5 * 60 * 1000,
    );
    this.intervalTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  async tick(now = new Date()): Promise<boolean> {
    if (this.isRunning) {
      return false;
    }

    this.isRunning = true;
    try {
      const summary = await this.interviewsService.processOverdueInterviews(
        now,
        this.graceMinutes,
      );
      if (summary.flagged > 0) {
        this.logger.log(
          `Overdue interview sweep: evaluated=${summary.evaluated}, flagged_no_show=${summary.flagged}`,
        );
      }
      return true;
    } catch (err) {
      this.logger.error(
        `Overdue interview sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    } finally {
      this.isRunning = false;
    }
  }
}
