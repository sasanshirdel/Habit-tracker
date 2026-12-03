import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import type {
  AppNotification,
  NotificationList,
  NotificationPreferences,
  NotificationUnreadCount,
} from '@habit/shared-types';
import type {
  NotificationListQuery,
  NotificationPreferencesSaveRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toNotificationApiError } from './notification-api.errors.js';
import { NotificationService } from './notification.service.js';
import {
  notificationIdParamSchema,
  notificationListParamsSchema,
  notificationListSchema,
  notificationNotFoundErrorSchema,
  notificationPreferencesBodySchema,
  notificationPreferencesSchema,
  notificationReadAllSchema,
  notificationSchema,
  notificationUnreadCountSchema,
} from './notifications.schemas.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s notification answers 404 exactly like a missing one.';

const notFound = { description: 'Not one of yours.', schema: notificationNotFoundErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toNotificationApiError(error);
  }
}

const notificationId = () =>
  Param('notificationId', new ZodValidationPipe(notificationIdParamSchema));

/**
 * In-app notification centre (backlog P8-04, ADR-0070) under `/api/v1/notifications`. No
 * `@Public`, so the global `AuthGuard` requires a session and, for writes, the CSRF token; every
 * query is owner-scoped. Clients poll the unread count (no websockets).
 */
@ApiTag('Notifications', 'Your in-app notifications and notification preferences.')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationService) {}

  @ApiDoc({
    operationId: 'listNotifications',
    summary: 'Your notifications',
    description: `Newest first, without dismissed or expired ones. \`unread=true\` lists unread only. \`limit\` 1..50 (default 20), \`cursor\` from \`page.nextCursor\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The notifications.', schema: notificationListSchema },
      400: invalid,
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(notificationListParamsSchema)) query: NotificationListQuery,
  ): Promise<NotificationList> {
    return this.notifications.list(user.userId, query);
  }

  @ApiDoc({
    operationId: 'getNotificationUnreadCount',
    summary: 'Unread count',
    description: `How many visible notifications are unread (polled by the header bell). ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The count.', schema: notificationUnreadCountSchema } },
  })
  @Get('unread-count')
  async unreadCount(@CurrentUser() user: RequestPrincipal): Promise<NotificationUnreadCount> {
    return { count: await this.notifications.unreadCount(user.userId) };
  }

  @ApiDoc({
    operationId: 'markAllNotificationsRead',
    summary: 'Mark all read',
    description: `Marks every visible unread notification read. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'How many changed.', schema: notificationReadAllSchema } },
  })
  @HttpCode(HttpStatus.OK)
  @Post('read-all')
  async readAll(@CurrentUser() user: RequestPrincipal): Promise<{ updated: number }> {
    return { updated: await this.notifications.markAllRead(user.userId) };
  }

  @ApiDoc({
    operationId: 'markNotificationRead',
    summary: 'Mark read',
    description: `Marks one notification read; reading it again keeps the first time. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The notification.', schema: notificationSchema },
      400: invalid,
      404: notFound,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':notificationId/read')
  read(
    @CurrentUser() user: RequestPrincipal,
    @notificationId() id: string,
  ): Promise<AppNotification> {
    return mapped(() => this.notifications.markRead(user.userId, id));
  }

  @ApiDoc({
    operationId: 'dismissNotification',
    summary: 'Dismiss',
    description: `Removes a notification from your list (idempotent). ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Dismissed.' }, 400: invalid, 404: notFound },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':notificationId')
  async dismiss(
    @CurrentUser() user: RequestPrincipal,
    @notificationId() id: string,
  ): Promise<void> {
    await mapped(() => this.notifications.dismiss(user.userId, id));
  }
}

/** Preferences (P8-04, ADR-0070) under `/api/v1/notification-preferences`. */
@ApiTag('Notifications', 'Your in-app notifications and notification preferences.')
@Controller('notification-preferences')
export class NotificationPreferencesController {
  constructor(private readonly notifications: NotificationService) {}

  @ApiDoc({
    operationId: 'getNotificationPreferences',
    summary: 'Notification preferences',
    description: `Category × channel choices (defaults: in-app on, push and email off), which channels are available, quiet hours and the time zone they are read in. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The preferences.', schema: notificationPreferencesSchema } },
  })
  @Get()
  get(@CurrentUser() user: RequestPrincipal): Promise<NotificationPreferences> {
    return this.notifications.preferences(user.userId);
  }

  @ApiDoc({
    operationId: 'saveNotificationPreferences',
    summary: 'Save notification preferences',
    description: `Saves the categories and/or quiet hours sent; the rest keep their value. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The preferences.', schema: notificationPreferencesSchema },
      400: invalid,
    },
  })
  @Put()
  save(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(notificationPreferencesBodySchema))
    body: NotificationPreferencesSaveRequest,
  ): Promise<NotificationPreferences> {
    return this.notifications.savePreferences(user.userId, body);
  }
}
