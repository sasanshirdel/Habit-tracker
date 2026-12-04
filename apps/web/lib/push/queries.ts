'use client';

import type { PushDevice, PushDeviceList, PushPublicKey } from '@habit/shared-types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { currentPushSubscription, subscribeThisDevice } from './client';

/**
 * Data layer of Web Push (backlog P8-05, ADR-0071) over `/push`. UX only: the API scopes every
 * subscription to the signed-in user and session.
 */

const publicKeyKey = ['push', 'public-key'] as const;
export const pushDevicesKey = ['push', 'devices'] as const;

export function usePushPublicKey() {
  return useQuery({
    queryKey: publicKeyKey,
    queryFn: ({ signal }) => api.get<PushPublicKey>('/push/public-key', { signal }),
    staleTime: 60 * 60_000,
  });
}

export function usePushDevices(enabled: boolean) {
  return useQuery({
    queryKey: pushDevicesKey,
    queryFn: ({ signal }) => api.get<PushDeviceList>('/push/subscriptions', { signal }),
    enabled,
  });
}

/** Asks permission, subscribes this browser and registers it with the API. */
export function useEnablePush() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (publicKey: string) => {
      const json = await subscribeThisDevice(publicKey);
      return api.post<PushDevice>('/push/subscriptions', {
        endpoint: json.endpoint,
        expirationTime: json.expirationTime ?? null,
        keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: pushDevicesKey }),
  });
}

/** Removes a device on the server; for this browser's own device also unsubscribes locally. */
export function useRemovePushDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (device: Pick<PushDevice, 'id' | 'current'>) => {
      await api.delete<void>(`/push/subscriptions/${device.id}`);
      if (device.current) {
        const subscription = await currentPushSubscription().catch(() => null);
        await subscription?.unsubscribe().catch(() => false);
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: pushDevicesKey }),
  });
}
