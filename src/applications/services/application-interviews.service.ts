import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditService } from '../../audit/audit.service.js';
import { GoogleCalendarService } from '../../google-calendar/google-calendar.service.js';
import { MailService } from '../../mail/mail.service.js';
import { ScheduleInterviewDto } from '../dto/schedule-interview.dto.js';
import { RequestRescheduleDto } from '../dto/request-reschedule.dto.js';
import { RescheduleInterviewDto } from '../dto/reschedule-interview.dto.js';
import { CancelInterviewDto } from '../dto/cancel-interview.dto.js';
import { DeclareInterviewOutcomeDto } from '../dto/declare-interview-outcome.dto.js';
import { EventsGateway } from '../../events/events.gateway.js';
import { NotificationsService } from '../../notifications/notifications.service.js';

// meetings.meeting_date is a DATE column — strip the time portion in UTC.
function toDateOnly(d: Date): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
}

function isEndorsedStage(stage?: string | null): boolean {
  return String(stage || '').toLowerCase().includes('endorsed');
}

@Injectable()
export class ApplicationInterviewsService {
  private readonly logger = new Logger(ApplicationInterviewsService.name);
  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    private googleCalendarService: GoogleCalendarService,
    private mailService: MailService,
    private eventsGateway: EventsGateway,
    private notificationsService: NotificationsService,
  ) {}

  private async resolveTargetMeeting(
    applicationId: number,
    meetingId?: number,
  ) {
    if (meetingId != null) {
      return this.prisma.meeting.findFirst({
        where: { meeting_id: meetingId, application_id: applicationId },
      });
    }
    return this.prisma.meeting.findFirst({
      where: { application_id: applicationId },
      orderBy: [{ scheduled_at: 'desc' }, { meeting_id: 'desc' }],
    });
  }

  // 1. Staff schedules interview with automated Google Meet & Calendar creation
  async scheduleInterview(
    employeeUserId: number,
    applicationId: number,
    dto: ScheduleInterviewDto,
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
      include: { user: true },
    });

    if (!employee) {
      throw new BadRequestException(
        'Reviewing staff employee record not found.',
      );
    }

    const application = await this.prisma.application.findUnique({
      where: { application_id: applicationId },
      include: {
        scholar_profile: {
          include: { user: true },
        },
      },
    });

    if (!application) {
      throw new NotFoundException(`Application ID ${applicationId} not found.`);
    }

    const docs = await this.prisma.scholarDocument.findMany({
      where: { scholar_profile_id: application.scholar_profile_id },
      select: { document_id: true, status: true },
    });
    if (docs.length === 0) {
      throw new BadRequestException(
        'Cannot schedule interview because the applicant has not submitted any documents.',
      );
    }
    const hasVerified = docs.some((d) => d.status === 'VERIFIED');
    if (!hasVerified) {
      const hasConfirmed = docs.some((d) => d.status === 'STUDENT_CONFIRMED');
      if (!hasConfirmed) {
        throw new BadRequestException(
          'Cannot schedule interview because submitted document(s) have not been confirmed by the applicant yet.',
        );
      }
      throw new BadRequestException(
        'Cannot schedule interview: Uploaded academic document(s) (Form 9 / TOR) must be verified first.',
      );
    }

    const startTime = new Date(dto.interview_at);
    if (isNaN(startTime.getTime())) {
      throw new BadRequestException('Invalid interview date/time provided.');
    }

    const studentName =
      `${application.scholar_profile.first_name} ${application.scholar_profile.last_name}`.trim() ||
      'Applicant';
    const studentEmail = application.scholar_profile.user.email;
    const staffEmail = employee.user.email;
    const meetingTitle =
      employee.user?.role === 'GRANTOR'
        ? `ViaScholar Grantor Interview - ${studentName}`
        : `ViaScholar Scholarship Interview - ${studentName}`;
    const preservedStage = isEndorsedStage(application.stage)
      ? application.stage
      : 'Interview Scheduled';

    const calendarResult =
      await this.googleCalendarService.createInterviewEvent({
        title: meetingTitle,
        description:
          dto.provider_notes ||
          `Scholarship evaluation interview for ${studentName}.`,
        startTime,
        durationMinutes: dto.duration_minutes || 45,
        attendeeEmails: [studentEmail, staffEmail].filter(Boolean),
        manualLink: dto.manual_meeting_link,
      });

    const [updated] = await this.prisma.$transaction([
      this.prisma.application.update({
        where: { application_id: applicationId },
        data: {
          status: 'UNDER_REVIEW',
          stage: preservedStage,
          stage_updated_at: new Date(),
          interview_at: startTime,
          interview_meeting_link: calendarResult.meetingUrl,
          interview_calendar_event_id: calendarResult.eventId,
          provider_notes: dto.provider_notes,
          reschedule_reason: null,
          reviewed_by_employee_id: employee.employee_id,
        },
      }),
      this.prisma.meeting.create({
        data: {
          application_id: applicationId,
          scholar_profile_id: application.scholar_profile_id,
          employee_id: employee.employee_id,
          title: meetingTitle,
          meeting_date: toDateOnly(startTime),
          scheduled_at: startTime,
          duration_minutes: dto.duration_minutes || 45,
          meeting_link: calendarResult.meetingUrl,
          calendar_event_id: calendarResult.eventId,
          status: 'SCHEDULED',
          notes: dto.provider_notes,
        },
      }),
    ]);

    await this.auditService.log(
      employeeUserId,
      'INTERVIEW_SCHEDULED',
      `Interview scheduled for application ID ${applicationId} on ${startTime.toISOString()} with meeting link ${calendarResult.meetingUrl}.`,
    );

    // Send interview invitation email to student
    if (studentEmail) {
      void this.mailService.sendInterviewScheduled(studentEmail, {
        studentName,
        interviewAt: startTime,
        meetingLink: calendarResult.meetingUrl,
        notes: dto.provider_notes,
      });
    }

    const scheduledPayload = {
      applicationId,
      scholarProfileId: application.scholar_profile_id,
      studentName,
      interviewAt: startTime.toISOString(),
      meetingLink: calendarResult.meetingUrl,
      notes: dto.provider_notes,
    };
    this.eventsGateway.emitToStaff('interview:scheduled', scheduledPayload);
    if (application.scholar_profile?.user_id) {
      this.eventsGateway.emitToUser(
        application.scholar_profile.user_id,
        'interview:scheduled',
        scheduledPayload,
      );

      void this.notificationsService.notifyUser(
        application.scholar_profile.user_id,
        {
          title: 'Interview Scheduled',
          message:
            'An interview meeting has been scheduled for your application.',
          category: 'interview',
          link: '/scholarMeeting',
        },
      );
    }

    void this.notificationsService.notifyStaff({
      title: 'Interview Scheduled',
      message: `An interview meeting has been scheduled for ${studentName}.`,
      category: 'interview',
      link: '/CoordinatorMeeting',
    });

    return updated;
  }

  // 2. Student requests interview rescheduling
  async requestReschedule(studentUserId: number, dto: RequestRescheduleDto) {
    const scholar = await this.prisma.scholarProfile.findUnique({
      where: { user_id: studentUserId },
      include: {
        applications: {
          orderBy: { submitted_at: 'desc' },
          take: 1,
        },
        user: true,
      },
    });

    if (!scholar || scholar.applications.length === 0) {
      throw new NotFoundException('No application found for this student.');
    }

    const application = scholar.applications[0];
    if (!application.interview_at) {
      throw new BadRequestException(
        'There is no scheduled interview to reschedule.',
      );
    }

    const formattedReason =
      dto.reason +
      (dto.preferred_availability
        ? ` | Preferred: ${dto.preferred_availability}`
        : '');

    const updated = await this.prisma.application.update({
      where: { application_id: application.application_id },
      data: {
        stage: 'Interview Reschedule Requested',
        stage_updated_at: new Date(),
        reschedule_reason: formattedReason,
      },
    });

    await this.auditService.log(
      studentUserId,
      'INTERVIEW_RESCHEDULE_REQUESTED',
      `Student requested interview reschedule for application ID ${application.application_id}. Reason: ${formattedReason}`,
    );

    // Notify staff of the reschedule request
    const studentName =
      `${scholar.first_name} ${scholar.last_name}`.trim() || 'Applicant';

    void this.mailService.getStaffEmails().then((staffEmails) => {
      if (staffEmails.length > 0) {
        void this.mailService.sendInterviewRescheduleRequestedStaff(
          staffEmails,
          {
            studentName,
            reason: formattedReason,
            applicationId: application.application_id,
          },
        );
      }
    });

    this.eventsGateway.emitToStaff('interview:reschedule_requested', {
      applicationId: application.application_id,
      scholarProfileId: scholar.profile_id,
      studentName,
      reason: formattedReason,
      requestedAt: new Date().toISOString(),
    });

    void this.notificationsService.notifyStaff({
      title: 'Interview Reschedule Requested',
      message: `${studentName} requested to reschedule their interview meeting.`,
      category: 'interview',
      link: '/CoordinatorMeeting',
    });

    return updated;
  }

  // 3. Staff reschedules interview with updated Google Calendar event & Meet link
  async rescheduleInterview(
    employeeUserId: number,
    applicationId: number,
    dto: RescheduleInterviewDto,
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
      include: { user: true },
    });

    if (!employee) {
      throw new BadRequestException(
        'Reviewing staff employee record not found.',
      );
    }

    const application = await this.prisma.application.findUnique({
      where: { application_id: applicationId },
      include: {
        scholar_profile: {
          include: { user: true },
        },
      },
    });

    if (!application) {
      throw new NotFoundException(`Application ID ${applicationId} not found.`);
    }

    const newStartTime = new Date(dto.new_interview_at);
    if (isNaN(newStartTime.getTime())) {
      throw new BadRequestException('Invalid interview date/time provided.');
    }

    const studentName =
      `${application.scholar_profile?.first_name} ${application.scholar_profile?.last_name}`.trim() ||
      'Applicant';
    const studentEmail = application.scholar_profile?.user?.email;

    const existingMeeting =
      (await this.resolveTargetMeeting(applicationId, dto.meeting_id)) ??
      (application as any).meeting ??
      null;
    const existingMeetingStatus = String(
      existingMeeting?.status || '',
    ).toUpperCase();
    const currentMeetingLink =
      existingMeeting?.meeting_link ?? application.interview_meeting_link;
    let eventId =
      existingMeeting?.calendar_event_id ??
      application.interview_calendar_event_id;
    const shouldIssueFreshRoom =
      !dto.manual_meeting_link &&
      (!currentMeetingLink ||
        ['NO_SHOW', 'COMPLETED', 'CANCELLED'].includes(existingMeetingStatus));

    let meetingUrl = currentMeetingLink;
    const meetingTitle =
      existingMeeting?.title ||
      (employee.user?.role === 'GRANTOR'
        ? `ViaScholar Grantor Interview - ${studentName}`
        : `ViaScholar Scholarship Interview - ${studentName}`);

    if (shouldIssueFreshRoom) {
      if (currentMeetingLink) {
        void Promise.resolve(
          this.googleCalendarService.closeMeetSpace(currentMeetingLink),
        ).catch((err) => {
          this.logger.warn(
            `Failed to close old Meet space during reschedule: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      if (eventId) {
        void Promise.resolve(
          this.googleCalendarService.deleteInterviewEvent(eventId),
        ).catch((err) => {
          this.logger.warn(
            `Failed to delete old calendar event during reschedule: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }

      const staffEmail = employee.user?.email;

      const created = await this.googleCalendarService.createInterviewEvent({
        title: meetingTitle,
        description:
          dto.reschedule_notes ||
          application.provider_notes ||
          `Scholarship evaluation interview for ${studentName}.`,
        startTime: newStartTime,
        durationMinutes: dto.duration_minutes || 45,
        attendeeEmails: [studentEmail, staffEmail].filter(Boolean) as string[],
      });
      meetingUrl = created.meetingUrl;
      eventId = created.eventId ?? null;
    } else if (eventId) {
      const updateResult =
        await this.googleCalendarService.updateInterviewEvent(eventId, {
          newStartTime,
          durationMinutes: dto.duration_minutes || 45,
          notes: dto.reschedule_notes,
          manualLink: dto.manual_meeting_link,
        });
      if (updateResult.meetingUrl) {
        meetingUrl = updateResult.meetingUrl;
      }
    } else if (dto.manual_meeting_link) {
      meetingUrl = dto.manual_meeting_link;
    }

    const preservedStage = isEndorsedStage(application.stage)
      ? application.stage
      : 'Interview Rescheduled';

    const meetingWrite = existingMeeting?.meeting_id
      ? this.prisma.meeting.update({
          where: { meeting_id: existingMeeting.meeting_id },
          data: {
            meeting_date: toDateOnly(newStartTime),
            scheduled_at: newStartTime,
            duration_minutes: dto.duration_minutes || 45,
            meeting_link: meetingUrl,
            calendar_event_id: eventId,
            status: 'RESCHEDULED',
            notes: dto.reschedule_notes || existingMeeting.notes || application.provider_notes,
          },
        })
      : this.prisma.meeting.create({
          data: {
            application_id: applicationId,
            scholar_profile_id: application.scholar_profile_id,
            employee_id: employee.employee_id,
            title: meetingTitle,
            meeting_date: toDateOnly(newStartTime),
            scheduled_at: newStartTime,
            duration_minutes: dto.duration_minutes || 45,
            meeting_link: meetingUrl,
            calendar_event_id: eventId,
            status: 'RESCHEDULED',
            notes: dto.reschedule_notes || application.provider_notes,
          },
        });

    const [updated] = await this.prisma.$transaction([
      this.prisma.application.update({
        where: { application_id: applicationId },
        data: {
          stage: preservedStage,
          stage_updated_at: new Date(),
          interview_at: newStartTime,
          interview_meeting_link: meetingUrl,
          interview_calendar_event_id: eventId,
          provider_notes: dto.reschedule_notes || application.provider_notes,
          reschedule_reason: null,
          reviewed_by_employee_id: employee.employee_id,
        },
      }),
      meetingWrite,
    ]);

    await this.auditService.log(
      employeeUserId,
      'INTERVIEW_RESCHEDULED',
      `Interview rescheduled for application ID ${applicationId} to ${newStartTime.toISOString()}.`,
    );

    // Send updated schedule email to student
    if (studentEmail) {
      void this.mailService.sendInterviewRescheduled(studentEmail, {
        studentName,
        newInterviewAt: newStartTime,
        meetingLink: meetingUrl || undefined,
        notes: dto.reschedule_notes,
      });
    }

    const rescheduledPayload = {
      applicationId,
      scholarProfileId: application.scholar_profile_id,
      studentName,
      newInterviewAt: newStartTime.toISOString(),
      meetingLink: meetingUrl || undefined,
      notes: dto.reschedule_notes,
    };
    this.eventsGateway.emitToStaff('interview:rescheduled', rescheduledPayload);
    if (application.scholar_profile?.user_id) {
      this.eventsGateway.emitToUser(
        application.scholar_profile.user_id,
        'interview:rescheduled',
        rescheduledPayload,
      );

      void this.notificationsService.notifyUser(
        application.scholar_profile.user_id,
        {
          title: 'Interview Rescheduled',
          message: 'Your interview meeting has been rescheduled.',
          category: 'interview',
          link: '/scholarMeeting',
        },
      );
    }

    void this.notificationsService.notifyStaff({
      title: 'Interview Rescheduled',
      message: `Interview meeting for ${studentName} was rescheduled.`,
      category: 'interview',
      link: '/CoordinatorMeeting',
    });

    return updated;
  }

  // 4. Staff cancels an interview: drop the calendar event (best effort),
  // mark the mirrored meeting CANCELLED, and return the application to review.
  async cancelInterview(
    employeeUserId: number,
    applicationId: number,
    dto: CancelInterviewDto,
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });

    if (!employee) {
      throw new BadRequestException(
        'Reviewing staff employee record not found.',
      );
    }

    const application = await this.prisma.application.findUnique({
      where: { application_id: applicationId },
      include: {
        scholar_profile: {
          include: { user: true },
        },
      },
    });

    if (!application) {
      throw new NotFoundException(`Application ID ${applicationId} not found.`);
    }

    const targetMeeting =
      (await this.resolveTargetMeeting(applicationId, dto.meeting_id)) ??
      (application as any).meeting ??
      null;

    if (!application.interview_at && !targetMeeting) {
      throw new BadRequestException(
        `Application ID ${applicationId} has no active interview to cancel.`,
      );
    }

    const scheduledAt =
      targetMeeting?.scheduled_at || application.interview_at || new Date();
    const studentName =
      `${application.scholar_profile?.first_name} ${application.scholar_profile?.last_name}`.trim() ||
      'Applicant';
    const studentEmail = application.scholar_profile?.user?.email;

    const meetingLinkToClose =
      targetMeeting?.meeting_link ?? application.interview_meeting_link;
    const calendarEventToDelete =
      targetMeeting?.calendar_event_id ?? application.interview_calendar_event_id;

    // Best effort — close Meet space & delete calendar event (neither throws).
    if (meetingLinkToClose) {
      void Promise.resolve(
        this.googleCalendarService.closeMeetSpace(meetingLinkToClose),
      ).catch((err) => {
        this.logger.warn(
          `Failed to close Meet space during cancel: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    if (calendarEventToDelete) {
      void Promise.resolve(
        this.googleCalendarService.deleteInterviewEvent(calendarEventToDelete),
      ).catch((err) => {
        this.logger.warn(
          `Failed to delete calendar event during cancel: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    const endorsed = isEndorsedStage(application.stage);
    const meetingWrite = targetMeeting?.meeting_id
      ? this.prisma.meeting.update({
          where: { meeting_id: targetMeeting.meeting_id },
          data: {
            status: 'CANCELLED',
            notes: dto.reason,
          },
        })
      : this.prisma.meeting.create({
          data: {
            application_id: applicationId,
            scholar_profile_id: application.scholar_profile_id,
            employee_id: employee.employee_id,
            title: `ViaScholar Scholarship Interview - ${studentName}`,
            meeting_date: toDateOnly(scheduledAt),
            scheduled_at: scheduledAt,
            status: 'CANCELLED',
            notes: dto.reason,
          },
        });

    const [updated] = await this.prisma.$transaction([
      this.prisma.application.update({
        where: { application_id: applicationId },
        data: {
          status: 'UNDER_REVIEW',
          stage: endorsed ? application.stage : 'Under review',
          stage_updated_at: new Date(),
          ...(endorsed ? {} : { interview_at: null }),
          interview_meeting_link: null,
          interview_calendar_event_id: null,
          reschedule_reason: dto.reason ?? null,
          reviewed_by_employee_id: employee.employee_id,
        },
      }),
      meetingWrite,
    ]);

    await this.auditService.log(
      employeeUserId,
      'INTERVIEW_CANCELLED',
      `Interview cancelled for application ID ${applicationId} (was ${scheduledAt.toISOString()}). Reason: ${dto.reason ?? 'none given'}.`,
    );

    if (studentEmail) {
      void this.mailService.sendInterviewCancelled(studentEmail, {
        studentName,
        scheduledAt,
        reason: dto.reason,
      });
    }

    const cancelledPayload = {
      applicationId,
      scholarProfileId: application.scholar_profile_id,
      studentName,
      scheduledAt: scheduledAt.toISOString(),
      reason: dto.reason,
    };
    this.eventsGateway.emitToStaff('interview:cancelled', cancelledPayload);
    if (application.scholar_profile?.user_id) {
      this.eventsGateway.emitToUser(
        application.scholar_profile.user_id,
        'interview:cancelled',
        cancelledPayload,
      );

      void this.notificationsService.notifyUser(
        application.scholar_profile.user_id,
        {
          title: 'Interview Cancelled',
          message: 'Your interview meeting has been cancelled.',
          category: 'interview',
          link: '/scholarMeeting',
        },
      );
    }

    void this.notificationsService.notifyStaff({
      title: 'Interview Cancelled',
      message: `Interview meeting for ${studentName} was cancelled.`,
      category: 'interview',
      link: '/CoordinatorMeeting',
    });

    return updated;
  }

  // 5. Staff declares an interview COMPLETED and locks/closes the Google Meet room.
  async completeInterview(
    employeeUserId: number,
    applicationId: number,
    dto: DeclareInterviewOutcomeDto = {},
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });

    if (!employee) {
      throw new BadRequestException(
        'Reviewing staff employee record not found.',
      );
    }

    const application = await this.prisma.application.findUnique({
      where: { application_id: applicationId },
      include: {
        scholar_profile: {
          include: { user: true },
        },
      },
    });

    if (!application) {
      throw new NotFoundException(`Application ID ${applicationId} not found.`);
    }

    const meeting =
      (await this.resolveTargetMeeting(applicationId, dto.meeting_id)) ??
      (application as any).meeting ??
      null;
    if (!application.interview_at && !meeting) {
      throw new BadRequestException(
        `Application ID ${applicationId} has no scheduled interview to complete.`,
      );
    }

    if (String(meeting?.status || '').toUpperCase() === 'CANCELLED') {
      throw new BadRequestException(
        `Application ID ${applicationId} interview was cancelled and cannot be marked completed.`,
      );
    }

    const meetingLinkToClose =
      meeting?.meeting_link ?? application.interview_meeting_link;
    if (meetingLinkToClose) {
      void Promise.resolve(
        this.googleCalendarService.closeMeetSpace(meetingLinkToClose),
      ).catch((err) => {
        this.logger.warn(
          `Failed to close Meet space during interview completion: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    const now = new Date();
    const trimmedNotes = dto.notes?.trim();
    const wasNoShow = String(meeting?.status || '').toUpperCase() === 'NO_SHOW';
    const resolvedNotes = trimmedNotes
      ? trimmedNotes
      : wasNoShow
        ? null
        : meeting?.notes || application.provider_notes || null;
    const studentName =
      `${application.scholar_profile?.first_name} ${application.scholar_profile?.last_name}`.trim() ||
      'Applicant';
    const scheduledAt =
      meeting?.scheduled_at || application.interview_at || now;
    const preservedStage = isEndorsedStage(application.stage)
      ? application.stage
      : 'Interview Completed';

    const meetingWrite = meeting?.meeting_id
      ? this.prisma.meeting.update({
          where: { meeting_id: meeting.meeting_id },
          data: {
            status: 'COMPLETED',
            notes: resolvedNotes,
          },
        })
      : this.prisma.meeting.create({
          data: {
            application_id: applicationId,
            scholar_profile_id: application.scholar_profile_id,
            employee_id: employee.employee_id,
            title: `ViaScholar Scholarship Interview - ${studentName}`,
            meeting_date: toDateOnly(scheduledAt),
            scheduled_at: scheduledAt,
            status: 'COMPLETED',
            notes: resolvedNotes,
          },
        });

    const [updated] = await this.prisma.$transaction([
      this.prisma.application.update({
        where: { application_id: applicationId },
        data: {
          stage: preservedStage,
          stage_updated_at: now,
          interview_meeting_link: null,
          reschedule_reason: null,
          provider_notes: trimmedNotes || application.provider_notes,
          reviewed_by_employee_id: employee.employee_id,
        },
      }),
      meetingWrite,
    ]);

    await this.auditService.log(
      employeeUserId,
      'INTERVIEW_COMPLETED',
      `Interview marked COMPLETED for application ID ${applicationId}.${trimmedNotes ? ` Notes: ${trimmedNotes}` : ''}`,
    );

    const payload = {
      applicationId,
      scholarProfileId: application.scholar_profile_id,
      studentName,
      notes: trimmedNotes,
      completedAt: now.toISOString(),
    };
    this.eventsGateway.emitToStaff('interview:completed', payload);
    if (application.scholar_profile?.user_id) {
      this.eventsGateway.emitToUser(
        application.scholar_profile.user_id,
        'interview:completed',
        payload,
      );

      void this.notificationsService.notifyUser(
        application.scholar_profile.user_id,
        {
          title: 'Interview Completed',
          message:
            'Your scholarship interview has been marked as completed by the committee.',
          category: 'interview',
          link: '/ApplicantsApplication',
        },
      );
    }

    void this.notificationsService.notifyStaff({
      title: 'Interview Completed',
      message: `Interview with ${studentName} was marked as completed.`,
      category: 'interview',
      link: '/CoordinatorMeeting',
    });

    return updated;
  }

  // 6. Staff declares an interview NO_SHOW and locks/closes the Google Meet room.
  async markInterviewNoShow(
    employeeUserId: number,
    applicationId: number,
    dto: DeclareInterviewOutcomeDto = {},
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: employeeUserId },
    });

    if (!employee) {
      throw new BadRequestException(
        'Reviewing staff employee record not found.',
      );
    }

    const application = await this.prisma.application.findUnique({
      where: { application_id: applicationId },
      include: {
        scholar_profile: {
          include: { user: true },
        },
      },
    });

    if (!application) {
      throw new NotFoundException(`Application ID ${applicationId} not found.`);
    }

    const meeting =
      (await this.resolveTargetMeeting(applicationId, dto.meeting_id)) ??
      (application as any).meeting ??
      null;
    if (!application.interview_at && !meeting) {
      throw new BadRequestException(
        `Application ID ${applicationId} has no scheduled interview to mark as no-show.`,
      );
    }

    const currentMeetingStatus = String(meeting?.status || '').toUpperCase();
    if (['CANCELLED', 'COMPLETED'].includes(currentMeetingStatus)) {
      throw new BadRequestException(
        `Application ID ${applicationId} interview is already ${currentMeetingStatus.toLowerCase()}.`,
      );
    }

    const meetingLinkToClose =
      meeting?.meeting_link ?? application.interview_meeting_link;
    if (meetingLinkToClose) {
      void Promise.resolve(
        this.googleCalendarService.closeMeetSpace(meetingLinkToClose),
      ).catch((err) => {
        this.logger.warn(
          `Failed to close Meet space during interview no-show: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    const now = new Date();
    const reason =
      dto.reason?.trim() ||
      dto.notes?.trim() ||
      'Applicant did not attend the scheduled interview.';
    const studentName =
      `${application.scholar_profile?.first_name} ${application.scholar_profile?.last_name}`.trim() ||
      'Applicant';
    const studentEmail = application.scholar_profile?.user?.email;
    const scheduledAt =
      meeting?.scheduled_at || application.interview_at || now;
    const preservedStage = isEndorsedStage(application.stage)
      ? application.stage
      : 'Interview No-Show';

    const meetingWrite = meeting?.meeting_id
      ? this.prisma.meeting.update({
          where: { meeting_id: meeting.meeting_id },
          data: {
            status: 'NO_SHOW',
            notes: reason,
          },
        })
      : this.prisma.meeting.create({
          data: {
            application_id: applicationId,
            scholar_profile_id: application.scholar_profile_id,
            employee_id: employee.employee_id,
            title: `ViaScholar Scholarship Interview - ${studentName}`,
            meeting_date: toDateOnly(scheduledAt),
            scheduled_at: scheduledAt,
            status: 'NO_SHOW',
            notes: reason,
          },
        });

    const [updated] = await this.prisma.$transaction([
      this.prisma.application.update({
        where: { application_id: applicationId },
        data: {
          status: 'UNDER_REVIEW',
          stage: preservedStage,
          stage_updated_at: now,
          interview_meeting_link: null,
          reschedule_reason: reason,
          reviewed_by_employee_id: employee.employee_id,
        },
      }),
      meetingWrite,
    ]);

    await this.auditService.log(
      employeeUserId,
      'INTERVIEW_NO_SHOW',
      `Interview marked NO_SHOW for application ID ${applicationId}. Reason: ${reason}`,
    );

    if (studentEmail) {
      void this.mailService.sendInterviewNoShow(studentEmail, {
        studentName,
        scheduledAt,
        reason,
      });
    }

    const payload = {
      applicationId,
      scholarProfileId: application.scholar_profile_id,
      studentName,
      reason,
      flaggedAt: now.toISOString(),
    };
    this.eventsGateway.emitToStaff('interview:no_show', payload);
    if (application.scholar_profile?.user_id) {
      this.eventsGateway.emitToUser(
        application.scholar_profile.user_id,
        'interview:no_show',
        payload,
      );

      void this.notificationsService.notifyUser(
        application.scholar_profile.user_id,
        {
          title: 'Interview Marked as No-Show',
          message:
            'Your scheduled interview was marked as a no-show and the meeting link is now closed.',
          category: 'interview',
          link: '/ApplicantsApplication',
        },
      );
    }

    void this.notificationsService.notifyStaff({
      title: 'Interview No-Show',
      message: `Interview with ${studentName} was marked as no-show.`,
      category: 'interview',
      link: '/CoordinatorMeeting',
    });

    return updated;
  }

  // 7. Scheduled sweep: auto-flag overdue undeclared interviews as NO_SHOW and lock rooms.
  async processOverdueInterviews(
    now = new Date(),
    graceMinutes = 15,
  ): Promise<{ evaluated: number; flagged: number }> {
    const activeMeetings = await this.prisma.meeting.findMany({
      where: {
        status: { in: ['SCHEDULED', 'RESCHEDULED'] },
        scheduled_at: { not: null },
        application_id: { not: null },
      },
      include: {
        application: {
          include: {
            scholar_profile: {
              include: { user: true },
            },
          },
        },
      },
    });

    let flagged = 0;

    for (const meeting of activeMeetings) {
      if (!meeting.scheduled_at || !meeting.application_id || !meeting.application) {
        continue;
      }

      const durationMinutes = meeting.duration_minutes ?? 45;
      const cutoffMs =
        meeting.scheduled_at.getTime() +
        (durationMinutes + graceMinutes) * 60_000;
      if (now.getTime() < cutoffMs) {
        continue;
      }

      const meetingLink =
        meeting.meeting_link || meeting.application.interview_meeting_link;
      const hadActivity = meetingLink
        ? await this.googleCalendarService.hasMeetConferenceActivity(
            meetingLink,
          )
        : null;

      if (meetingLink) {
        await this.googleCalendarService.closeMeetSpace(meetingLink);
      }

      const autoReason =
        hadActivity === false
          ? 'Automatically flagged as no-show: nobody entered the Google Meet room within the scheduled time window.'
          : hadActivity === true
            ? 'Automatically flagged as no-show: room activity was detected, but the coordinator did not declare an outcome within the grace period. Staff may override to Completed or Reschedule.'
            : 'Automatically flagged as no-show: interview outcome was not declared within the scheduled time window.';

      const studentName =
        `${meeting.application.scholar_profile?.first_name} ${meeting.application.scholar_profile?.last_name}`.trim() ||
        'Applicant';
      const studentEmail = meeting.application.scholar_profile?.user?.email;

      await this.prisma.$transaction([
        this.prisma.meeting.update({
          where: { meeting_id: meeting.meeting_id },
          data: {
            status: 'NO_SHOW',
            notes: autoReason,
          },
        }),
        this.prisma.application.update({
          where: { application_id: meeting.application_id },
          data: {
            status: 'UNDER_REVIEW',
            stage: isEndorsedStage(meeting.application.stage)
              ? meeting.application.stage
              : 'Interview No-Show',
            stage_updated_at: now,
            interview_meeting_link: null,
            reschedule_reason: autoReason,
          },
        }),
      ]);

      flagged += 1;

      await this.auditService.log(
        null,
        'INTERVIEW_AUTO_NO_SHOW',
        `Interview automatically flagged as NO_SHOW for application ID ${meeting.application_id} (${autoReason}).`,
      );

      if (studentEmail) {
        void this.mailService.sendInterviewNoShow(studentEmail, {
          studentName,
          scheduledAt: meeting.scheduled_at,
          reason: autoReason,
        });
      }

      const payload = {
        applicationId: meeting.application_id,
        scholarProfileId: meeting.application.scholar_profile_id,
        studentName,
        reason: autoReason,
        autoFlagged: true,
        hadConferenceActivity: hadActivity,
        flaggedAt: now.toISOString(),
      };
      this.eventsGateway.emitToStaff('interview:no_show', payload);
      if (meeting.application.scholar_profile?.user_id) {
        this.eventsGateway.emitToUser(
          meeting.application.scholar_profile.user_id,
          'interview:no_show',
          payload,
        );

        void this.notificationsService.notifyUser(
          meeting.application.scholar_profile.user_id,
          {
            title: 'Interview Expired (No-Show)',
            message:
              'Your scheduled interview window has ended without completion and was flagged as a no-show.',
            category: 'interview',
            link: '/ApplicantsApplication',
          },
        );
      }

      void this.notificationsService.notifyStaff({
        title: 'Interview Auto-Flagged as No-Show',
        message: `Interview with ${studentName} expired past its ${graceMinutes}-minute grace period and was flagged as no-show.`,
        category: 'interview',
        link: '/CoordinatorMeeting',
      });
    }

    return { evaluated: activeMeetings.length, flagged };
  }
}
