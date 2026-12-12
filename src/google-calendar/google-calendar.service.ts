import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { google } from 'googleapis';
import { randomUUID } from 'crypto';

@Injectable()
export class GoogleCalendarService {
  private readonly logger = new Logger(GoogleCalendarService.name);
  private calendar: any = null;
  private isConfigured = false;

  constructor(private configService: ConfigService) {
    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    const clientSecret = this.configService.get<string>('GOOGLE_CLIENT_SECRET');
    const refreshToken = this.configService.get<string>('GOOGLE_REFRESH_TOKEN');

    if (clientId && clientSecret && refreshToken) {
      const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
      oauth2Client.setCredentials({ refresh_token: refreshToken });
      this.calendar = google.calendar({ version: 'v3', auth: oauth2Client });
      this.isConfigured = true;
      this.logger.log('Google Calendar API service initialized with OAuth2.');
    } else {
      this.logger.warn(
        'Google Calendar OAuth2 credentials (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN) not set. Automatic Google Meet link generation is unavailable until configured.',
      );
    }
  }

  async createInterviewEvent(params: {
    title: string;
    description?: string;
    startTime: Date;
    durationMinutes?: number;
    attendeeEmails: string[];
    manualLink?: string;
  }): Promise<{ meetingUrl: string; eventId?: string }> {
    if (params.manualLink?.trim()) {
      return { meetingUrl: params.manualLink.trim() };
    }

    if (!this.isConfigured || !this.calendar) {
      throw new ServiceUnavailableException(
        'Google Meet integration is not configured. Please set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN, or provide a manual Google Meet link.',
      );
    }

    const duration = params.durationMinutes || 45;
    const endTime = new Date(params.startTime.getTime() + duration * 60 * 1000);

    try {
      const calendarId =
        this.configService.get<string>('GOOGLE_CALENDAR_ID') || 'primary';

      const event = await this.calendar.events.insert({
        calendarId,
        conferenceDataVersion: 1,
        sendUpdates: 'all',
        requestBody: {
          summary: params.title,
          description: params.description,
          start: { dateTime: params.startTime.toISOString() },
          end: { dateTime: endTime.toISOString() },
          attendees: params.attendeeEmails
            .filter((e) => Boolean(e))
            .map((email) => ({ email })),
          conferenceData: {
            createRequest: {
              requestId: randomUUID(),
              conferenceSolutionKey: { type: 'hangoutsMeet' },
            },
          },
        },
      });

      const meetingUrl =
        event.data.hangoutLink ||
        event.data.conferenceData?.entryPoints?.find(
          (ep: any) => ep.entryPointType === 'video',
        )?.uri;

      if (!meetingUrl) {
        throw new ServiceUnavailableException(
          'Google Calendar created the event, but did not return a Google Meet link. Please try again or paste a manual Google Meet link.',
        );
      }

      return {
        meetingUrl,
        eventId: event.data.id,
      };
    } catch (error: any) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }

      this.logger.error(
        `Failed to create Google Calendar event: ${error?.message || error}`,
        error?.stack,
      );

      if (/invalid_grant/i.test(String(error?.message || error))) {
        throw new ServiceUnavailableException(
          'Google Calendar authorization has expired (invalid_grant). Please generate a new GOOGLE_REFRESH_TOKEN, or paste a manual Google Meet link.',
        );
      }

      throw new ServiceUnavailableException(
        'Failed to create a Google Meet link via Google Calendar. Please try again or paste a manual Google Meet link.',
      );
    }
  }

  async updateInterviewEvent(
    eventId: string,
    params: {
      newStartTime: Date;
      durationMinutes?: number;
      notes?: string;
      manualLink?: string;
    },
  ): Promise<{ meetingUrl?: string; eventId?: string }> {
    if (params.manualLink) {
      return { meetingUrl: params.manualLink, eventId };
    }

    if (this.isConfigured && this.calendar && eventId) {
      try {
        const calendarId =
          this.configService.get<string>('GOOGLE_CALENDAR_ID') || 'primary';
        const duration = params.durationMinutes || 45;
        const endTime = new Date(
          params.newStartTime.getTime() + duration * 60 * 1000,
        );

        const event = await this.calendar.events.patch({
          calendarId,
          eventId,
          sendUpdates: 'all',
          requestBody: {
            start: { dateTime: params.newStartTime.toISOString() },
            end: { dateTime: endTime.toISOString() },
            description: params.notes,
          },
        });

        const meetingUrl =
          event.data.hangoutLink ||
          event.data.conferenceData?.entryPoints?.find(
            (ep: any) => ep.entryPointType === 'video',
          )?.uri;

        return {
          meetingUrl: meetingUrl,
          eventId: event.data.id,
        };
      } catch (error: any) {
        this.logger.error(
          `Failed to update Google Calendar event ${eventId}: ${error?.message || error}`,
        );
      }
    }

    return { eventId };
  }

  async deleteInterviewEvent(eventId: string): Promise<void> {
    if (this.isConfigured && this.calendar && eventId) {
      try {
        const calendarId =
          this.configService.get<string>('GOOGLE_CALENDAR_ID') || 'primary';
        await this.calendar.events.delete({
          calendarId,
          eventId,
          sendUpdates: 'all',
        });
      } catch (error: any) {
        this.logger.error(
          `Failed to delete Google Calendar event ${eventId}: ${error?.message || error}`,
        );
      }
    }
  }
}
