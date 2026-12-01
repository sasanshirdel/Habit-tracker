'use client';

import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  toast,
} from '@habit/ui';
import { Trash2Icon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useDeleteAllMoodRecords } from '@/lib/wellbeing/queries';

/** "Delete all check-ins" with a confirmation dialog (P5-05); works whether tracking is on or off. */
export function DeleteAllDialog({ label }: { label: string }) {
  const t = useTranslations('wellbeing.confirmDeleteAll');
  const [open, setOpen] = useState(false);
  const removeAll = useDeleteAllMoodRecords();

  async function onConfirm() {
    try {
      const { deleted } = await removeAll.mutateAsync();
      toast({ title: t('done', { count: deleted }), variant: 'success' });
      setOpen(false);
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" className="min-h-11 self-start" data-wellbeing-delete-all="">
          <Trash2Icon aria-hidden="true" />
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={t('cancel')} data-wellbeing-delete-all-dialog="">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('body')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {t('cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="danger"
            className="min-h-11"
            aria-disabled={removeAll.isPending}
            onClick={() => {
              if (!removeAll.isPending) void onConfirm();
            }}
          >
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
