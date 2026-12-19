import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';
import { calendar } from '@googleapis/calendar';
import { meet } from '@googleapis/meet';
import { randomUUID } from 'crypto';

@Injectable()
export class GoogleCalendarService {
  private readonly logger = new Logger(GoogleCalendarService.name);
  private calendar: any = null;
  private meet: any = null;
  private isConfigured = false;

  private extractMeetCode(meetingUrl?: string | null): string | null {
    if (!meetingUrl) return null;
    const match = meetingUrl.match(
      /meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i,
    );
    return match ? match[1].toLowerCase() : null;
  }

  constructor(private configService: ConfigService) {
    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    const clientSecret = this.configService.get<string>('GOOGLE_CLIENT_SECRET');
    const refreshToken = this.configService.get<string>('GOOGLE_REFRESH_TOKEN');

    if (clientId && clientSecret && refreshToken) {
      const oauth2Client = new OAuth2Client(clientId, clientSecret);
      oauth2Client.setCredentials({ refresh_token: refreshToken });
      this.calendar = calendar({ version: 'v3', auth: oauth2Client });
      this.meet =
        typeof meet === 'function'
          ? meet({ version: 'v2', auth: oauth2Client })
          : null;
      this.isConfigured = true;
      this.logger.log('Google Calendar API service initialized with OAuth2.');
    } else {
      this.logger.warn(
        'Google Calendar OAuth2 credentials (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN) not set. Automatic Google Meet link generation is unavailable until configured.',
      );
    }
  }

  /**
   * Attempts to create an OPEN Google Meet space via the Meet REST API v2
   * so any participant can join directly without waiting for a host to admit them.
   * Returns null (logging a warning) on non-fatal errors so Calendar fallback can proceed.
   */
  private async tryCreateOpenMeetSpace(): Promise<string | null> {
    if (!this.meet?.spaces?.create) {
      return null;
    }

    try {
      const space = await this.meet.spaces.create({
        requestBody: {
          config: {
            accessType: 'OPEN',
          },
        },
      });
      return space?.data?.meetingUri?.trim() || null;
    } catch (error: any) {
      if (/invalid_grant/i.test(String(error?.message || error))) {
        throw error;
      }

      this.logger.warn(
        `Google Meet REST API v2 space creation failed; falling back to Google Calendar conference generation: ${error?.message || error}`,
      );
      return null;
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
    const attendees = params.attendeeEmails
      .filter((e) => Boolean(e))
      .map((email) => ({ email }));

    try {
      const calendarId =
        this.configService.get<string>('GOOGLE_CALENDAR_ID') || 'primary';

      const openMeetUrl = await this.tryCreateOpenMeetSpace();

      if (openMeetUrl) {
        const trimmedDescription = params.description?.trim();
        const eventDescription = trimmedDescription
          ? `${trimmedDescription}\n\nGoogle Meet Link: ${openMeetUrl}`
          : `Google Meet Link: ${openMeetUrl}`;

        const event = await this.calendar.events.insert({
          calendarId,
          sendUpdates: 'all',
          requestBody: {
            summary: params.title,
            description: eventDescription,
            location: openMeetUrl,
            start: { dateTime: params.startTime.toISOString() },
            end: { dateTime: endTime.toISOString() },
            attendees,
          },
        });

        return {
          meetingUrl: openMeetUrl,
          eventId: event.data.id,
        };
      }

      const event = await this.calendar.events.insert({
        calendarId,
        conferenceDataVersion: 1,
        sendUpdates: 'all',
        requestBody: {
          summary: params.title,
          description: params.description,
          start: { dateTime: params.startTime.toISOString() },
          end: { dateTime: endTime.toISOString() },
          attendees,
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

  /**
   * Ends any active conference and locks the Meet space to RESTRICTED access
   * so participants cannot re-enter after the interview ends or is flagged.
   */
  async closeMeetSpace(meetingUrl?: string | null): Promise<boolean> {
    const code = this.extractMeetCode(meetingUrl);
    if (!this.isConfigured || !this.meet?.spaces || !code) {
      return false;
    }

    try {
      const res = await this.meet.spaces.get({ name: `spaces/${code}` });
      const spaceName = res?.data?.name;
      if (!spaceName) {
        return false;
      }

      if (typeof this.meet.spaces.endActiveConference === 'function') {
        try {
          await this.meet.spaces.endActiveConference({
            name: spaceName,
            requestBody: {},
          });
        } catch {
          // Ignore errors when no conference is currently active in the space.
        }
      }

      if (typeof this.meet.spaces.patch === 'function') {
        try {
          await this.meet.spaces.patch({
            name: spaceName,
            updateMask: 'config.accessType',
            requestBody: {
              config: {
                accessType: 'RESTRICTED',
              },
            },
          });
        } catch (patchErr: any) {
          // Consumer @gmail.com accounts do not allow setting RESTRICTED via API
          // ("This feature is not available to this user."); fall back to TRUSTED
          // so uninvited guests still require host admission.
          try {
            await this.meet.spaces.patch({
              name: spaceName,
              updateMask: 'config.accessType',
              requestBody: {
                config: {
                  accessType: 'TRUSTED',
                },
              },
            });
          } catch {
            throw patchErr;
          }
        }
      }

      return true;
    } catch (error: any) {
      this.logger.warn(
        `Failed to close Google Meet space for code ${code}: ${error?.message || error}`,
      );
      return false;
    }
  }

  /**
   * Checks whether any Google Meet conference record exists for the given meeting URL.
   * Returns null if unconfigured, non-Meet link, or the Meet API call fails.
   */
  async hasMeetConferenceActivity(
    meetingUrl?: string | null,
  ): Promise<boolean | null> {
    const code = this.extractMeetCode(meetingUrl);
    if (!this.isConfigured || !this.meet?.conferenceRecords?.list || !code) {
      return null;
    }

    try {
      const res = await this.meet.conferenceRecords.list({
        filter: `space.meeting_code = "${code}"`,
        pageSize: 1,
      });
      return (res?.data?.conferenceRecords?.length ?? 0) > 0;
    } catch (error: any) {
      this.logger.warn(
        `Failed to check Google Meet conference records for ${code}: ${error?.message || error}`,
      );
      return null;
    }
  }
}
