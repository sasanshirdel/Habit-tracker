import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { GeneratedReviewsService } from './generated-reviews.service.js';
import { toReview } from './reviews.service.js';

/**
 * The reviews section (`reviews`) of the user's data export (P4-09, ADR-0025, ADR-0047): every
 * review with its answers and, once completed, its frozen metrics. Account deletion needs nothing
 * here: the table cascades from `users`. P6-06 (ADR-0060): the generated weekly and monthly
 * reviews (`generatedReviews`, with the current names of what they refer to) are included too.
 */
@Injectable()
export class ReviewsDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'reviews';
  readonly tables = { reviews: 'included', generated_reviews: 'included' } as const;

  constructor(
    private readonly registry: UserDataExportRegistry,
    private readonly generated: GeneratedReviewsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const rows = await db.review.findMany({
      where: { userId },
      orderBy: [{ periodStart: 'asc' }, { kind: 'asc' }],
    });
    return {
      reviews: rows.map((row) => toReview(row, null)),
      generatedReviews: await this.generated.exportRows(db, userId),
    };
  }
}
