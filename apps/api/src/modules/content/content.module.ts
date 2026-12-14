import { Module } from '@nestjs/common';
import { ContentController } from './content.controller.js';
import { ContentService } from './content.service.js';

/**
 * Help content (backlog P10-10 part 1, ADR-0097): the published help articles and FAQ items under
 * `GET /api/v1/help`, cached in Redis. The admin module imports it for {@link ContentService}'s
 * cache invalidation after a publish; the content writes themselves live in the admin module
 * (`/api/v1/admin/content`, audited).
 */
@Module({
  controllers: [ContentController],
  providers: [ContentService],
  exports: [ContentService],
})
export class ContentModule {}
