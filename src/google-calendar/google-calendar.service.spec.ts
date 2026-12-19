import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { GoogleCalendarService } from './google-calendar.service.js';
import { ConfigService } from '@nestjs/config';

// Asymmetric matchers are untyped; cast once so nested properties satisfy the linter.
const objectMatching = (shape: Record<string, unknown>) =>
  expect.objectContaining(shape) as Record<string, unknown>;

const {
  mockInsert,
  mockPatch,
  mockDelete,
  mockMeetCreate,
  mockMeetGet,
  mockMeetEndActiveConference,
  mockMeetPatch,
  mockConferenceRecordsList,
} = vi.hoisted(() => ({
  mockInsert: vi.fn(),
  mockPatch: vi.fn(),
  mockDelete: vi.fn(),
  mockMeetCreate: vi.fn(),
  mockMeetGet: vi.fn(),
  mockMeetEndActiveConference: vi.fn(),
  mockMeetPatch: vi.fn(),
  mockConferenceRecordsList: vi.fn(),
}));

vi.mock('google-auth-library', () => ({
  OAuth2Client: class MockOAuth2Client {
    setCredentials = vi.fn();
  },
}));

vi.mock('@googleapis/calendar', () => ({
  calendar: () => ({
    events: {
      insert: mockInsert,
      patch: mockPatch,
      delete: mockDelete,
    },
  }),
}));

vi.mock('@googleapis/meet', () => ({
  meet: () => ({
    spaces: {
      create: mockMeetCreate,
      get: mockMeetGet,
      endActiveConference: mockMeetEndActiveConference,
      patch: mockMeetPatch,
    },
    conferenceRecords: {
      list: mockConferenceRecordsList,
    },
  }),
}));

vi.mock('crypto', () => ({
  randomUUID: () => 'fixed-uuid-for-tests',
}));

const createConfigMock = (
  overrides: Record<string, string> = {},
): { get: ReturnType<typeof vi.fn> } => ({
  get: vi.fn(
    (key: string) =>
      ({
        GOOGLE_CLIENT_ID: 'client-id',
        GOOGLE_CLIENT_SECRET: 'client-secret',
        GOOGLE_REFRESH_TOKEN: 'refresh-token',
        GOOGLE_CALENDAR_ID: 'primary-calendar',
        ...overrides,
      })[key],
  ),
});

describe('GoogleCalendarService', () => {
  const buildService = async (config: ReturnType<typeof createConfigMock>) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GoogleCalendarService,
        { provide: ConfigService, useValue: config },
      ],
    }).compile();

    return module.get<GoogleCalendarService>(GoogleCalendarService);
  };

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    mockInsert.mockReset();
    mockPatch.mockReset();
    mockDelete.mockReset();
    mockMeetCreate.mockReset();
    mockMeetGet.mockReset();
    mockMeetEndActiveConference.mockReset();
    mockMeetPatch.mockReset();
    mockConferenceRecordsList.mockReset();

    mockMeetCreate.mockRejectedValue(new Error('Meet API not enabled'));
    mockMeetGet.mockResolvedValue({ data: { name: 'spaces/space-id-123' } });
    mockMeetEndActiveConference.mockResolvedValue({ data: {} });
    mockMeetPatch.mockResolvedValue({ data: {} });
    mockConferenceRecordsList.mockResolvedValue({ data: { conferenceRecords: [] } });

    mockInsert.mockResolvedValue({
      data: {
        id: 'event-123',
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
      },
    });
    mockPatch.mockResolvedValue({
      data: {
        id: 'event-123',
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
      },
    });
    mockDelete.mockResolvedValue({ data: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('configures the OAuth2 client and calendar when credentials are present', async () => {
    const service = await buildService(createConfigMock());

    expect(mockInsert).not.toHaveBeenCalled();
    await service.createInterviewEvent({
      title: 'G',
      startTime: new Date('2026-09-01T10:00:00.000Z'),
      attendeeEmails: ['student@example.com'],
    });

    expect(mockInsert).toHaveBeenCalled();
  });

  it('throws ServiceUnavailableException when credentials are missing', async () => {
    const service = await buildService(
      createConfigMock({
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
        GOOGLE_REFRESH_TOKEN: '',
      }),
    );

    await expect(
      service.createInterviewEvent({
        title: 'Scholar Interview',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        attendeeEmails: ['student@example.com'],
      }),
    ).rejects.toThrow(
      new ServiceUnavailableException(
        'Google Meet integration is not configured. Please set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN, or provide a manual Google Meet link.',
      ),
    );

    expect(mockInsert).not.toHaveBeenCalled();
  });

  describe('createInterviewEvent', () => {
    it('returns the manual meeting link without calling the calendar API', async () => {
      const service = await buildService(createConfigMock());

      const result = await service.createInterviewEvent({
        title: 'Scholar Interview',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        attendeeEmails: ['student@example.com'],
        manualLink: 'https://meet.google.com/man-uall-ink',
      });

      expect(result).toEqual({
        meetingUrl: 'https://meet.google.com/man-uall-ink',
      });
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('creates a calendar event and returns the meeting url and event id', async () => {
      const service = await buildService(createConfigMock());

      const result = await service.createInterviewEvent({
        title: 'Scholar Interview with Juan Dela Cruz',
        description: 'Interview notes',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        durationMinutes: 60,
        attendeeEmails: ['student@example.com', '', 'staff@example.com'],
      });

      expect(mockInsert).toHaveBeenCalledWith(
        objectMatching({
          calendarId: 'primary-calendar',
          conferenceDataVersion: 1,
          sendUpdates: 'all',
          requestBody: objectMatching({
            summary: 'Scholar Interview with Juan Dela Cruz',
            description: 'Interview notes',
            attendees: [
              { email: 'student@example.com' },
              { email: 'staff@example.com' },
            ],
          }),
        }),
      );
      expect(result).toEqual({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        eventId: 'event-123',
      });
    });

    it('trims empty attendee emails', async () => {
      const service = await buildService(createConfigMock());

      await service.createInterviewEvent({
        title: 'Interview',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        attendeeEmails: ['a@example.com', '', 'b@example.com'],
      });

      const body = (
        mockInsert.mock.calls[0][0] as {
          requestBody: { attendees: Array<{ email: string }> };
        }
      ).requestBody;
      expect(body.attendees).toEqual([
        { email: 'a@example.com' },
        { email: 'b@example.com' },
      ]);
    });

    it('computes the event end time from duration', async () => {
      const service = await buildService(createConfigMock());

      await service.createInterviewEvent({
        title: 'Interview',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        durationMinutes: 90,
        attendeeEmails: ['student@example.com'],
      });

      const body = (
        mockInsert.mock.calls[0][0] as {
          requestBody: {
            start: { dateTime: string };
            end: { dateTime: string };
          };
        }
      ).requestBody;
      expect(body.start.dateTime).toBe('2026-09-01T10:00:00.000Z');
      expect(body.end.dateTime).toBe('2026-09-01T11:30:00.000Z');
    });

    it('uses the entry point video link when hangoutLink is missing', async () => {
      mockInsert.mockResolvedValue({
        data: {
          id: 'event-123',
          hangoutLink: null,
          conferenceData: {
            entryPoints: [
              { entryPointType: 'phone', uri: 'tel:+1-000' },
              { entryPointType: 'video', uri: 'https://meet.google.com/xyz' },
            ],
          },
        },
      });
      const service = await buildService(createConfigMock());

      const result = await service.createInterviewEvent({
        title: 'Interview',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        attendeeEmails: ['student@example.com'],
      });

      expect(result.meetingUrl).toBe('https://meet.google.com/xyz');
    });

    it('throws an invalid_grant ServiceUnavailableException when OAuth authorization expires', async () => {
      mockInsert.mockRejectedValue(new Error('invalid_grant'));
      const service = await buildService(createConfigMock());

      await expect(
        service.createInterviewEvent({
          title: 'Scholar Interview with Juan!',
          startTime: new Date('2026-09-01T10:00:00.000Z'),
          attendeeEmails: ['student@example.com'],
        }),
      ).rejects.toThrow(
        new ServiceUnavailableException(
          'Google Calendar authorization has expired (invalid_grant). Please generate a new GOOGLE_REFRESH_TOKEN, or paste a manual Google Meet link.',
        ),
      );
    });

    it('throws ServiceUnavailableException when the calendar API fails', async () => {
      mockInsert.mockRejectedValue(new Error('calendar timeout'));
      const service = await buildService(createConfigMock());

      await expect(
        service.createInterviewEvent({
          title: 'Scholar Interview with Juan!',
          startTime: new Date('2026-09-01T10:00:00.000Z'),
          attendeeEmails: ['student@example.com'],
        }),
      ).rejects.toThrow(
        new ServiceUnavailableException(
          'Failed to create a Google Meet link via Google Calendar. Please try again or paste a manual Google Meet link.',
        ),
      );
    });

    it('throws ServiceUnavailableException when the event data has no usable Meet link', async () => {
      mockInsert.mockResolvedValue({
        data: {
          id: 'event-123',
          hangoutLink: null,
          conferenceData: null,
        },
      });
      const service = await buildService(createConfigMock());

      await expect(
        service.createInterviewEvent({
          title: 'Interview',
          startTime: new Date('2026-09-01T10:00:00.000Z'),
          attendeeEmails: ['student@example.com'],
        }),
      ).rejects.toThrow(
        new ServiceUnavailableException(
          'Google Calendar created the event, but did not return a Google Meet link. Please try again or paste a manual Google Meet link.',
        ),
      );
    });

    it('creates an OPEN Google Meet space and attaches it to the Calendar event when Meet API v2 succeeds', async () => {
      mockMeetCreate.mockResolvedValue({
        data: {
          meetingUri: 'https://meet.google.com/open-room-xyz',
        },
      });
      mockInsert.mockResolvedValue({
        data: {
          id: 'event-open-123',
        },
      });
      const service = await buildService(createConfigMock());

      const result = await service.createInterviewEvent({
        title: 'Scholarship Interview',
        description: 'Panel interview session',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        attendeeEmails: ['student@example.com'],
      });

      expect(mockMeetCreate).toHaveBeenCalledWith({
        requestBody: {
          config: {
            accessType: 'OPEN',
          },
        },
      });
      expect(mockInsert).toHaveBeenCalledWith({
        calendarId: 'primary-calendar',
        sendUpdates: 'all',
        requestBody: expect.objectContaining({
          summary: 'Scholarship Interview',
          location: 'https://meet.google.com/open-room-xyz',
          description:
            'Panel interview session\n\nGoogle Meet Link: https://meet.google.com/open-room-xyz',
        }),
      });
      const insertArg = mockInsert.mock.calls[0][0];
      expect(insertArg.conferenceDataVersion).toBeUndefined();
      expect(insertArg.requestBody.conferenceData).toBeUndefined();
      expect(result).toEqual({
        meetingUrl: 'https://meet.google.com/open-room-xyz',
        eventId: 'event-open-123',
      });
    });

    it('falls back cleanly to Calendar hangoutsMeet when Meet API v2 throws a non-auth error', async () => {
      mockMeetCreate.mockRejectedValue(
        new Error('403 PERMISSION_DENIED: Meet API requires Workspace'),
      );
      const service = await buildService(createConfigMock());

      const result = await service.createInterviewEvent({
        title: 'Fallback Interview',
        startTime: new Date('2026-09-01T10:00:00.000Z'),
        attendeeEmails: ['student@example.com'],
      });

      expect(mockMeetCreate).toHaveBeenCalledTimes(1);
      expect(mockInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          conferenceDataVersion: 1,
        }),
      );
      expect(result).toEqual({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        eventId: 'event-123',
      });
    });

    it('propagates invalid_grant from Meet API v2 immediately without calling Calendar insert', async () => {
      mockMeetCreate.mockRejectedValue(new Error('invalid_grant'));
      const service = await buildService(createConfigMock());

      await expect(
        service.createInterviewEvent({
          title: 'Expired Token Interview',
          startTime: new Date('2026-09-01T10:00:00.000Z'),
          attendeeEmails: ['student@example.com'],
        }),
      ).rejects.toThrow(
        new ServiceUnavailableException(
          'Google Calendar authorization has expired (invalid_grant). Please generate a new GOOGLE_REFRESH_TOKEN, or paste a manual Google Meet link.',
        ),
      );
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });

  describe('updateInterviewEvent', () => {
    it('returns the manual link without calling the calendar API', async () => {
      const service = await buildService(createConfigMock());

      const result = await service.updateInterviewEvent('event-123', {
        newStartTime: new Date('2026-09-01T10:00:00.000Z'),
        manualLink: 'https://meet.google.com/man-uall-ink',
      });

      expect(result).toEqual({
        meetingUrl: 'https://meet.google.com/man-uall-ink',
        eventId: 'event-123',
      });
      expect(mockPatch).not.toHaveBeenCalled();
    });

    it('updates the event and returns the new meeting link', async () => {
      const service = await buildService(createConfigMock());

      const result = await service.updateInterviewEvent('event-123', {
        newStartTime: new Date('2026-09-01T10:00:00.000Z'),
        durationMinutes: 30,
        notes: 'Bring your documents',
      });

      expect(mockPatch).toHaveBeenCalledWith(
        objectMatching({
          calendarId: 'primary-calendar',
          eventId: 'event-123',
          requestBody: objectMatching({
            description: 'Bring your documents',
          }),
        }),
      );
      expect(result).toEqual({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        eventId: 'event-123',
      });
    });

    it('returns the event id without a link when the calendar API fails', async () => {
      mockPatch.mockRejectedValue(new Error('invalid refresh token'));
      const service = await buildService(createConfigMock());

      const result = await service.updateInterviewEvent('event-123', {
        newStartTime: new Date('2026-09-01T10:00:00.000Z'),
      });

      expect(result).toEqual({ eventId: 'event-123' });
    });

    it('returns only the event id when no calendar client is configured', async () => {
      const service = await buildService(
        createConfigMock({
          GOOGLE_CLIENT_ID: '',
          GOOGLE_CLIENT_SECRET: '',
          GOOGLE_REFRESH_TOKEN: '',
        }),
      );

      const result = await service.updateInterviewEvent('event-123', {
        newStartTime: new Date('2026-09-01T10:00:00.000Z'),
      });

      expect(result).toEqual({ eventId: 'event-123' });
      expect(mockPatch).not.toHaveBeenCalled();
    });
  });

  describe('deleteInterviewEvent', () => {
    it('deletes the calendar event when configured', async () => {
      const service = await buildService(createConfigMock());

      await service.deleteInterviewEvent('event-123');

      expect(mockDelete).toHaveBeenCalledWith({
        calendarId: 'primary-calendar',
        eventId: 'event-123',
        sendUpdates: 'all',
      });
    });

    it('logs and does not throw when the delete fails', async () => {
      mockDelete.mockRejectedValue(new Error('invalid refresh token'));
      const service = await buildService(createConfigMock());

      await expect(
        service.deleteInterviewEvent('event-123'),
      ).resolves.toBeUndefined();
    });

    it('does nothing when no calendar client is configured', async () => {
      const service = await buildService(
        createConfigMock({
          GOOGLE_CLIENT_ID: '',
          GOOGLE_CLIENT_SECRET: '',
          GOOGLE_REFRESH_TOKEN: '',
        }),
      );

      await service.deleteInterviewEvent('event-123');

      expect(mockDelete).not.toHaveBeenCalled();
    });
  });

  describe('closeMeetSpace', () => {
    it('ends any active conference and restricts access on a valid Meet URL', async () => {
      const service = await buildService(createConfigMock());

      const closed = await service.closeMeetSpace(
        'https://meet.google.com/abc-defg-hij',
      );

      expect(closed).toBe(true);
      expect(mockMeetGet).toHaveBeenCalledWith({ name: 'spaces/abc-defg-hij' });
      expect(mockMeetEndActiveConference).toHaveBeenCalledWith({
        name: 'spaces/space-id-123',
        requestBody: {},
      });
      expect(mockMeetPatch).toHaveBeenCalledWith({
        name: 'spaces/space-id-123',
        updateMask: 'config.accessType',
        requestBody: {
          config: {
            accessType: 'RESTRICTED',
          },
        },
      });
    });

    it('still locks the space to RESTRICTED if endActiveConference throws when no call is active', async () => {
      mockMeetEndActiveConference.mockRejectedValue(
        new Error('No active conference'),
      );
      const service = await buildService(createConfigMock());

      const closed = await service.closeMeetSpace(
        'https://meet.google.com/abc-defg-hij',
      );

      expect(closed).toBe(true);
      expect(mockMeetPatch).toHaveBeenCalledWith({
        name: 'spaces/space-id-123',
        updateMask: 'config.accessType',
        requestBody: {
          config: {
            accessType: 'RESTRICTED',
          },
        },
      });
    });

    it('falls back to TRUSTED when RESTRICTED is unavailable for consumer accounts', async () => {
      mockMeetPatch
        .mockRejectedValueOnce(
          new Error('This feature is not available to this user.'),
        )
        .mockResolvedValueOnce({ data: {} });
      const service = await buildService(createConfigMock());

      const closed = await service.closeMeetSpace(
        'https://meet.google.com/abc-defg-hij',
      );

      expect(closed).toBe(true);
      expect(mockMeetPatch).toHaveBeenNthCalledWith(1, {
        name: 'spaces/space-id-123',
        updateMask: 'config.accessType',
        requestBody: {
          config: {
            accessType: 'RESTRICTED',
          },
        },
      });
      expect(mockMeetPatch).toHaveBeenNthCalledWith(2, {
        name: 'spaces/space-id-123',
        updateMask: 'config.accessType',
        requestBody: {
          config: {
            accessType: 'TRUSTED',
          },
        },
      });
    });

    it('returns false for non-Meet URLs without calling Meet API', async () => {
      const service = await buildService(createConfigMock());

      const closed = await service.closeMeetSpace('https://example.com/room');

      expect(closed).toBe(false);
      expect(mockMeetGet).not.toHaveBeenCalled();
    });
  });

  describe('hasMeetConferenceActivity', () => {
    it('returns true when conference records exist for the meeting code', async () => {
      mockConferenceRecordsList.mockResolvedValue({
        data: { conferenceRecords: [{ name: 'conferenceRecords/rec-1' }] },
      });
      const service = await buildService(createConfigMock());

      const active = await service.hasMeetConferenceActivity(
        'https://meet.google.com/abc-defg-hij',
      );

      expect(active).toBe(true);
      expect(mockConferenceRecordsList).toHaveBeenCalledWith({
        filter: 'space.meeting_code = "abc-defg-hij"',
        pageSize: 1,
      });
    });

    it('returns false when no conference records exist', async () => {
      mockConferenceRecordsList.mockResolvedValue({
        data: { conferenceRecords: [] },
      });
      const service = await buildService(createConfigMock());

      const active = await service.hasMeetConferenceActivity(
        'https://meet.google.com/abc-defg-hij',
      );

      expect(active).toBe(false);
    });

    it('returns null on API error or non-Meet URL', async () => {
      mockConferenceRecordsList.mockRejectedValue(new Error('API error'));
      const service = await buildService(createConfigMock());

      await expect(
        service.hasMeetConferenceActivity(
          'https://meet.google.com/abc-defg-hij',
        ),
      ).resolves.toBeNull();
      await expect(
        service.hasMeetConferenceActivity('https://example.com/room'),
      ).resolves.toBeNull();
    });
  });
});
