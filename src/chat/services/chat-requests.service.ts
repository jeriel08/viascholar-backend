import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { EventsGateway } from '../../events/events.gateway.js';
import { RequestGrantorDto } from '../dto/request-grantor.dto.js';
import { RespondRequestDto } from '../dto/respond-request.dto.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { AppCacheService } from '../../common/cache/app-cache.service.js';
import { SAFE_USER_SELECT } from '../../common/prisma-selects.js';

@Injectable()
export class ChatRequestsService {
  private static readonly STAFF_DIRECTORY_TTL_MS = 60_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsGateway: EventsGateway,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly cache?: AppCacheService,
  ) {}

  private async getCachedStaffByRole(role: 'COORDINATOR' | 'GRANTOR') {
    const load = () =>
      this.prisma.user.findMany({
        where: {
          role,
          is_active: true,
        },
        include: { employee: true },
        orderBy: { employee: { first_name: 'asc' } },
      });

    if (!this.cache) {
      return load();
    }

    return this.cache.wrap(
      `chat:staff:${role}`,
      load,
      ChatRequestsService.STAFF_DIRECTORY_TTL_MS,
    );
  }

  // Get all available coordinators for scholar directory
  async getCoordinators(currentUserId: number) {
    const [coordinators, existingConvos] = await Promise.all([
      this.getCachedStaffByRole('COORDINATOR'),
      this.prisma.conversation.findMany({
        where: {
          scholar_user_id: currentUserId,
        },
      }),
    ]);

    const convMap = new Map(
      existingConvos.map((c) => [c.coordinator_user_id, c]),
    );

    return coordinators.map((c) => {
      const conv = convMap.get(c.user_id);
      return {
        user_id: c.user_id,
        email: c.email,
        role: c.role,
        first_name: c.employee?.first_name || '',
        last_name: c.employee?.last_name || '',
        title: c.employee?.title || 'Scholarship Coordinator',
        department: c.employee?.department || 'Scholarship Office',
        avatar_url: c.employee?.avatar_url || null,
        conversation_id: conv?.conversation_id || null,
        status: conv?.status || 'ACTIVE',
      };
    });
  }

  // Get all available grantors with scholar request status
  async getGrantors(currentUserId: number) {
    const [grantors, existingConvos] = await Promise.all([
      this.getCachedStaffByRole('GRANTOR'),
      this.prisma.conversation.findMany({
        where: {
          scholar_user_id: currentUserId,
        },
      }),
    ]);

    const convMap = new Map(
      existingConvos.map((c) => [c.coordinator_user_id, c]),
    );

    return grantors.map((g) => {
      const conv = convMap.get(g.user_id);
      return {
        user_id: g.user_id,
        email: g.email,
        role: g.role,
        first_name: g.employee?.first_name || '',
        last_name: g.employee?.last_name || '',
        title: g.employee?.title || 'Scholarship Grantor',
        department: g.employee?.department || 'Partner Organization',
        avatar_url: g.employee?.avatar_url || null,
        conversation_id: conv?.conversation_id || null,
        status: conv ? conv.status : 'NONE',
        request_note: conv?.request_note || null,
      };
    });
  }

  // Request message access to a grantor
  async requestGrantorAccess(scholarUserId: number, dto: RequestGrantorDto) {
    if (scholarUserId === dto.grantor_user_id) {
      throw new BadRequestException('Invalid target user.');
    }

    const grantor = await this.prisma.user.findUnique({
      where: { user_id: dto.grantor_user_id },
      include: { employee: true },
    });

    if (!grantor || grantor.role !== 'GRANTOR') {
      throw new NotFoundException('Grantor not found.');
    }

    let conversation = await this.prisma.conversation.findUnique({
      where: {
        scholar_user_id_coordinator_user_id: {
          scholar_user_id: scholarUserId,
          coordinator_user_id: dto.grantor_user_id,
        },
      },
      include: {
        scholar: {
          select: {
            ...SAFE_USER_SELECT,
            scholar_profile: true,
          },
        },
        coordinator: {
          select: {
            ...SAFE_USER_SELECT,
            employee: true,
          },
        },
      },
    });

    if (conversation) {
      if (conversation.status === 'ACTIVE') {
        return conversation;
      }
      conversation = await this.prisma.conversation.update({
        where: { conversation_id: conversation.conversation_id },
        data: {
          status: 'PENDING_REQUEST',
          request_note: dto.reason,
          subject: dto.subject || 'Scholar Message Request',
        },
        include: {
          scholar: {
            select: {
              ...SAFE_USER_SELECT,
              scholar_profile: true,
            },
          },
          coordinator: {
            select: {
              ...SAFE_USER_SELECT,
              employee: true,
            },
          },
        },
      });
    } else {
      conversation = await this.prisma.conversation.create({
        data: {
          scholar_user_id: scholarUserId,
          coordinator_user_id: dto.grantor_user_id,
          status: 'PENDING_REQUEST',
          request_note: dto.reason,
          subject: dto.subject || 'Scholar Message Request',
        },
        include: {
          scholar: {
            select: {
              ...SAFE_USER_SELECT,
              scholar_profile: true,
            },
          },
          coordinator: {
            select: {
              ...SAFE_USER_SELECT,
              employee: true,
            },
          },
        },
      });
    }

    const scholarProfile = conversation.scholar.scholar_profile;
    const scholarName =
      `${scholarProfile?.first_name || ''} ${scholarProfile?.last_name || ''}`.trim() ||
      'Scholar';

    // Notify the grantor via WebSocket
    this.eventsGateway.emitToUser(dto.grantor_user_id, 'chat:message_request', {
      conversationId: conversation.conversation_id,
      scholarUserId,
      scholarName,
      subject: conversation.subject,
      reason: dto.reason,
    });

    void this.notificationsService.notifyUser(dto.grantor_user_id, {
      title: 'Message Access Request',
      message: `${scholarName} requested permission to start a direct message thread with you.`,
      category: 'chat',
      link: '/grantMessage',
    });

    return conversation;
  }

  // Respond to message request (Grantor accepts or declines)
  async respondToRequest(
    userId: number,
    conversationId: number,
    dto: RespondRequestDto,
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { conversation_id: conversationId },
      include: {
        scholar: {
          select: {
            ...SAFE_USER_SELECT,
            scholar_profile: true,
          },
        },
        coordinator: {
          select: {
            ...SAFE_USER_SELECT,
            employee: true,
          },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException(
        `Conversation ID ${conversationId} not found.`,
      );
    }

    if (conversation.coordinator_user_id !== userId) {
      const user = await this.prisma.user.findUnique({
        where: { user_id: userId },
      });
      if (!user || !['ADMIN', 'COORDINATOR', 'GRANTOR'].includes(user.role)) {
        throw new ForbiddenException(
          'Only the recipient grantor or staff can respond to this request.',
        );
      }
    }

    const newStatus = dto.action === 'ACCEPT' ? 'ACTIVE' : 'REJECTED';

    const updated = await this.prisma.conversation.update({
      where: { conversation_id: conversationId },
      data: { status: newStatus },
      include: {
        scholar: {
          select: {
            ...SAFE_USER_SELECT,
            scholar_profile: true,
          },
        },
        coordinator: {
          select: {
            ...SAFE_USER_SELECT,
            employee: true,
          },
        },
      },
    });

    // Notify the scholar in real-time
    this.eventsGateway.emitToUser(
      conversation.scholar_user_id,
      'chat:request_responded',
      {
        conversationId,
        status: newStatus,
        respondedByUserId: userId,
      },
    );

    void this.notificationsService.notifyUser(conversation.scholar_user_id, {
      title: 'Message Request Update',
      message: `Your message request was ${newStatus === 'ACTIVE' ? 'accepted! You can now chat.' : 'declined.'}`,
      category: 'chat',
      link: '/scholarMessage',
    });

    this.eventsGateway.emitToRoom(
      `conversation_${conversationId}`,
      'chat:request_responded',
      {
        conversationId,
        status: newStatus,
        respondedByUserId: userId,
      },
    );

    return updated;
  }
}
