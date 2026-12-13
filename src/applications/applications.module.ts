import { Module } from '@nestjs/common';
import { ApplicationsService } from './applications.service.js';
import { ApplicationInterviewsService } from './services/application-interviews.service.js';
import { ApplicationStageService } from './services/application-stage.service.js';
import { InterviewExpiryScheduler } from './services/interview-expiry.scheduler.js';
import { ApplicationsController } from './applications.controller.js';
import { GoogleCalendarModule } from '../google-calendar/google-calendar.module.js';

@Module({
  imports: [GoogleCalendarModule],
  providers: [
    ApplicationsService,
    ApplicationInterviewsService,
    ApplicationStageService,
    InterviewExpiryScheduler,
  ],
  controllers: [ApplicationsController],
  exports: [
    ApplicationsService,
    ApplicationInterviewsService,
    ApplicationStageService,
  ],
})
export class ApplicationsModule {}
