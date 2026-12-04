import { EmailChannelAdapter } from './email-channel.adapter.js';
import {
  InAppChannelAdapter,
  NOTIFICATION_CHANNEL_ADAPTERS,
  type NotificationChannelAdapter,
} from './notification-channels.js';
import { PushChannelAdapter } from './push-channel.adapter.js';

/** The adapter list as a provider (shared by the API and worker modules). */
export const channelAdaptersProvider = {
  provide: NOTIFICATION_CHANNEL_ADAPTERS,
  useFactory: (
    inApp: InAppChannelAdapter,
    push: PushChannelAdapter,
    email: EmailChannelAdapter,
  ): NotificationChannelAdapter[] => [inApp, push, email],
  inject: [InAppChannelAdapter, PushChannelAdapter, EmailChannelAdapter],
};
