import { Body, Controller, Get, Patch } from '@nestjs/common';
import {
  settingsUpdateSchema,
  type Settings,
  type SettingsUpdate,
} from '@paperless-starfruit/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { SettingsService } from './settings.service';

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get(): Settings {
    return this.settings.get();
  }

  @Patch()
  update(@Body(new ZodValidationPipe(settingsUpdateSchema)) patch: SettingsUpdate): Settings {
    return this.settings.update(patch);
  }
}
