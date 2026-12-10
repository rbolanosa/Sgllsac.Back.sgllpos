import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { DocLookupService } from '../../domain/services/doc-lookup.service';
import { DocLookupConfigDto } from '../../application/dto/company-settings.dto';

/** Proxy hacia la API de consulta DNI/RUC: la key nunca sale del servidor. */
@Controller({ path: 'doc-lookup', version: '1' })
export class DocLookupController {
  constructor(private readonly service: DocLookupService) {}

  @Get('config')
  getConfig() {
    return this.service.getConfig();
  }

  @Put('config')
  saveConfig(@Body() dto: DocLookupConfigDto) {
    return this.service.saveConfig(dto);
  }

  @Delete('config')
  removeKey() {
    return this.service.removeKey();
  }

  @Post('test')
  @HttpCode(HttpStatus.OK)
  test(@Body() dto: DocLookupConfigDto) {
    return this.service.test(dto);
  }

  @Get(':doc')
  lookup(@Param('doc') doc: string) {
    return this.service.lookup(doc);
  }
}
