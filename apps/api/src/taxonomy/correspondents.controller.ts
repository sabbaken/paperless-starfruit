import { BadGatewayException, BadRequestException, Controller, Get } from '@nestjs/common';
import type { CorrespondentView } from '@paperless-starfruit/shared';
import { ConnectionService } from '../connection/connection.service';
import { PaperlessError } from '../paperless/paperless.error';
import { SettingsService } from '../settings/settings.service';
import { TaxonomyService } from './taxonomy.service';

const norm = (s: string) => s.trim().toLowerCase();

/** Correspondents that can be assigned from the review screen. */
@Controller('correspondents')
export class CorrespondentsController {
  constructor(
    private readonly connection: ConnectionService,
    private readonly taxonomy: TaxonomyService,
    private readonly settings: SettingsService,
  ) {}

  @Get()
  async list(): Promise<CorrespondentView[]> {
    const client = this.connection.getClient();
    if (!client) throw new BadRequestException('Connect your paperless instance first.');
    // Approval drops blacklisted names, so offering them would be a silent no-op.
    const blacklist = new Set(this.settings.get().correspondentBlacklist.map(norm));
    try {
      const { correspondents } = await this.taxonomy.getSnapshot(client, true);
      return correspondents
        .filter((c) => !blacklist.has(norm(c.name)))
        .map(({ id, name }) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if (err instanceof PaperlessError) throw new BadGatewayException(err.message);
      throw err;
    }
  }
}
