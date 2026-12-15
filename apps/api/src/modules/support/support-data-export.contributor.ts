import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { customerTicketView } from './support.policy.js';

/**
 * The support section (`support`) of the user's data export (P10-11 part 1, ADR-0025, ADR-0098):
 * every ticket the user opened with its whole thread, exactly as the user sees it (support
 * replies as `support`, no staff identity or assignment). Account deletion needs nothing here:
 * both tables cascade from `users`.
 */
@Injectable()
export class SupportDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'support';
  readonly tables = { support_tickets: 'included', support_messages: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const rows = await db.supportTicket.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        category: true,
        subject: true,
        status: true,
        createdAt: true,
        lastMessageAt: true,
        messages: { select: { id: true, authorType: true, body: true, createdAt: true } },
      },
    });
    return { tickets: rows.map(customerTicketView) };
  }
}
