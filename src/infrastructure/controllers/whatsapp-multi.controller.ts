import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  ParseIntPipe,
  Query,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { WhatsappMultiService } from '../services/whatsapp-multi.service';

@ApiTags('WhatsApp')
@ApiBearerAuth('JWT-auth')
@Controller('whatsapp')
export class WhatsappMultiController {
  constructor(private readonly whatsappService: WhatsappMultiService) {}

  @Get('status')
  @ApiOperation({
    summary: 'Verificar estado de conexión de WhatsApp para la empresa',
  })
  getStatus() {
    return this.whatsappService.getStatus();
  }

  @Get('qr')
  @ApiOperation({
    summary:
      'Obtener el código QR para vincular WhatsApp (solo con credenciales válidas)',
  })
  getQr() {
    return this.whatsappService.getQr();
  }

  @Post('logout')
  @ApiOperation({ summary: 'Desvincular el WhatsApp de la empresa' })
  logout() {
    return this.whatsappService.logout();
  }

  // ── Bandeja de entrada ──────────────────────────────────────────────────
  @Get('chats')
  @ApiOperation({
    summary:
      'Conversaciones de WhatsApp (con el cliente de SGLLPOS si coincide el teléfono)',
  })
  getChats(@Query('search') search?: string) {
    return this.whatsappService.getChats(search);
  }

  @Get('chats/:jid/messages')
  @ApiOperation({ summary: 'Mensajes de una conversación' })
  getChatMessages(@Param('jid') jid: string, @Query('before') before?: string) {
    return this.whatsappService.getChatMessages(
      jid,
      before ? Number(before) : undefined,
    );
  }

  @Post('chats/:jid/send')
  @ApiOperation({ summary: 'Responder en una conversación' })
  replyToChat(@Param('jid') jid: string, @Body() body: { message: string }) {
    return this.whatsappService.replyToChat(jid, body?.message);
  }

  @Post('chats/:jid/read')
  @ApiOperation({ summary: 'Marcar una conversación como leída' })
  markChatRead(@Param('jid') jid: string) {
    return this.whatsappService.markChatRead(jid);
  }

  @Get('messages/:id/media')
  @ApiOperation({ summary: 'Descargar el archivo de un mensaje' })
  async getMedia(@Param('id') id: string, @Res() res: Response) {
    const { buffer, contentType, disposition } =
      await this.whatsappService.getMessageMedia(id);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buffer);
  }

  // ── Plantillas ──────────────────────────────────────────────────────────
  @Get('templates')
  @ApiOperation({ summary: 'Plantillas de mensajes' })
  getTemplates() {
    return this.whatsappService.getTemplates();
  }

  @Post('templates')
  createTemplate(@Body() body: { name: string; body: string }) {
    return this.whatsappService.createTemplate(body);
  }

  @Put('templates/:id')
  updateTemplate(
    @Param('id') id: string,
    @Body() body: { name: string; body: string },
  ) {
    return this.whatsappService.updateTemplate(id, body);
  }

  @Delete('templates/:id')
  deleteTemplate(@Param('id') id: string) {
    return this.whatsappService.deleteTemplate(id);
  }

  // ── Estadísticas ────────────────────────────────────────────────────────
  @Get('stats')
  @ApiOperation({ summary: 'Estadísticas de mensajes' })
  getStats(@Query('days') days?: string) {
    return this.whatsappService.getStats(days ? Number(days) : 30);
  }

  @Get('contacts')
  @ApiOperation({
    summary: 'Obtener lista de contactos desde la tabla clientes',
  })
  getContacts() {
    return this.whatsappService.getContacts();
  }

  @Post('send-text')
  @ApiOperation({ summary: 'Enviar mensaje de texto individual por WhatsApp' })
  sendText(@Body() body: { to: string; message: string }) {
    return this.whatsappService.sendText(body.to, body.message);
  }

  @Post('send-voucher/:saleId')
  @ApiOperation({
    summary: 'Enviar comprobante electrónico PDF por WhatsApp a un cliente',
  })
  sendVoucher(
    @Param('saleId', ParseIntPipe) saleId: number,
    @Body() body: { phone?: string },
  ) {
    return this.whatsappService.sendVoucher(saleId, body?.phone);
  }
}
