import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import FormData from 'form-data';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CompanySettingsEntity } from '../../domain/entities/company-settings.entity';
import { CustomerEntity } from '../../domain/entities/customer.entity';
import { SaleEntity } from '../../domain/entities/sale.entity';
import { WhatsappAdapter } from '../../infrastructure/adapters/whatsapp.adapter';

const DEFAULT_API_URL = 'https://apiwatsapp-production.up.railway.app';

interface WhatsappConfig {
  baseUrl: string;
  companyId: string;
  apiKey: string | null;
  company: CompanySettingsEntity | null;
}

@Injectable()
export class WhatsappMultiService {
  private readonly logger = new Logger(WhatsappMultiService.name);

  constructor(
    @InjectRepository(CompanySettingsEntity)
    private readonly companyRepo: Repository<CompanySettingsEntity>,
    @InjectRepository(CustomerEntity)
    private readonly customerRepo: Repository<CustomerEntity>,
    @InjectRepository(SaleEntity)
    private readonly saleRepo: Repository<SaleEntity>,
    private readonly whatsappAdapter: WhatsappAdapter,
  ) {}

  private async getCompanyConfig(): Promise<WhatsappConfig> {
    let company = await this.companyRepo.findOne({ where: { id: 1 } });
    if (!company) {
      company = await this.companyRepo.findOne({ where: {} });
    }
    const baseUrl = (company?.whatsappApiUrl || DEFAULT_API_URL)
      .trim()
      .replace(/\/+$/, '');
    const companyId = (company?.whatsappCompanyId || '').trim();
    const apiKey = (company?.whatsappApiKey || '').trim() || null;
    return { baseUrl, companyId, apiKey, company };
  }

  /** Falta algún dato que entrega el administrador de la API. */
  private missingConfig(cfg: WhatsappConfig): string | null {
    if (!cfg.companyId)
      return 'Falta el ID de Empresa. Ingrésalo en Configuración → WhatsApp.';
    if (!cfg.apiKey)
      return 'Falta la API Key. Ingresa la que te entregó el administrador en Configuración → WhatsApp.';
    return null;
  }

  private headers(cfg: WhatsappConfig): Record<string, string> {
    return { 'x-company-id': cfg.companyId, 'x-api-key': cfg.apiKey || '' };
  }

  /** Convierte la respuesta de error de la API de WhatsApp en un mensaje claro para el usuario. */
  private errorMessage(error: unknown, fallback: string): string {
    const err = error as AxiosError<any>;
    const status = err?.response?.status;
    const apiMsg = err?.response?.data?.error || err?.response?.data?.message;

    if (status === 401)
      return 'API Key inválida para este ID de Empresa. Verifica las credenciales que te entregó el administrador.';
    if (status === 404 && apiMsg)
      return 'El ID de Empresa no está registrado en el servidor de WhatsApp. Verifica que esté bien escrito.';
    if (status === 402 || status === 429)
      return apiMsg || 'Tu suscripción de WhatsApp no está activa.';
    if (apiMsg) return apiMsg;
    if (err?.code === 'ECONNABORTED')
      return 'El servidor de WhatsApp tardó demasiado en responder.';
    if (err?.code === 'ENOTFOUND' || err?.code === 'ECONNREFUSED')
      return 'No se pudo contactar al servidor de WhatsApp. Verifica la URL.';
    return err?.message || fallback;
  }

  private normalizePhone(to: string): string {
    const clean = String(to || '').replace(/\D/g, '');
    return clean.length === 9 ? `51${clean}` : clean;
  }

  /**
   * Estado de la conexión. No genera QR: el QR solo se pide con getQr(),
   * cuando el usuario pulsa "Guardar y conectar" o "Cargar QR".
   */
  async getStatus() {
    const cfg = await this.getCompanyConfig();
    const base = {
      companyId: cfg.companyId,
      baseUrl: cfg.baseUrl,
      hasApiKey: !!cfg.apiKey,
    };

    const missing = this.missingConfig(cfg);
    if (missing)
      return { ...base, configured: false, connected: false, error: missing };

    try {
      const { data } = await axios.get(`${cfg.baseUrl}/status`, {
        headers: this.headers(cfg),
        timeout: 10000,
      });
      return {
        ...base,
        configured: true,
        companyId: data?.companyId || cfg.companyId,
        connected: data?.connected === true,
        waitingForQR: data?.waitingForQR === true,
        phone: data?.me || null,
        subscription: data?.subscription || null,
      };
    } catch (error) {
      const err = error as AxiosError<any>;
      return {
        ...base,
        configured: true,
        connected: false,
        error: this.errorMessage(
          error,
          'Error de conexión con la API de WhatsApp',
        ),
        errorStatus: err?.response?.status || null,
        subscription: err?.response?.data?.subscription || null,
      };
    }
  }

  /** Pide el QR para vincular. La API lo genera solo cuando se solicita con credenciales válidas. */
  async getQr() {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);

    try {
      const { data } = await axios.get(`${cfg.baseUrl}/qr`, {
        params: { format: 'json' },
        headers: this.headers(cfg),
        timeout: 15000,
      });
      return {
        connected: data?.connected === true,
        qrcode: data?.qr || null,
        subscription: data?.subscription || null,
      };
    } catch (error) {
      throw new BadRequestException(
        this.errorMessage(error, 'No se pudo obtener el código QR'),
      );
    }
  }

  /** Desvincula el WhatsApp de la empresa. */
  async logout() {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);

    try {
      const { data } = await axios.post(
        `${cfg.baseUrl}/logout`,
        {},
        { headers: this.headers(cfg), timeout: 15000 },
      );
      return {
        success: true,
        message: data?.message || 'WhatsApp desvinculado',
      };
    } catch (error) {
      throw new BadRequestException(
        this.errorMessage(error, 'No se pudo desvincular WhatsApp'),
      );
    }
  }

  /**
   * Send single text message
   * POST /send-text
   */
  async sendText(to: string, message: string) {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);
    const phone = this.normalizePhone(to);

    let data: any;
    try {
      const response = await axios.post(
        `${cfg.baseUrl}/send-text`,
        { to: phone, message },
        {
          headers: { 'Content-Type': 'application/json', ...this.headers(cfg) },
          timeout: 30000,
        },
      );
      data = response.data;
    } catch (error) {
      // 207 = algún número falló; axios no lo trata como error, así que aquí solo llegan errores reales
      throw new BadRequestException(
        `No se pudo enviar el mensaje por WhatsApp: ${this.errorMessage(error, 'Error enviando mensaje')}`,
      );
    }

    const result = data?.results?.[0];
    if (data?.success === false || (result && result.success === false)) {
      throw new BadRequestException(
        `No se pudo enviar el mensaje por WhatsApp: ${result?.error || data?.error || 'error desconocido'}`,
      );
    }
    return data;
  }

  /** Envía un PDF por POST /send-media y valida el resultado del envío. */
  private async postMedia(
    cfg: WhatsappConfig,
    phone: string,
    caption: string,
    file: Buffer,
    fileName: string,
  ) {
    const form = new FormData();
    form.append('to', phone);
    form.append('caption', caption);
    form.append('file', file, {
      filename: fileName,
      contentType: 'application/pdf',
    });

    const response = await axios.post(`${cfg.baseUrl}/send-media`, form, {
      headers: { ...form.getHeaders(), ...this.headers(cfg) },
      timeout: 60000,
      maxBodyLength: Infinity,
    });
    const result = response.data?.results?.[0];
    if (
      response.data?.success === false ||
      (result && result.success === false)
    ) {
      throw new Error(
        result?.error || response.data?.error || 'error desconocido',
      );
    }
    return response.data;
  }

  /**
   * Send a PDF file (base64) directly via POST /send-media
   * Used by SaleService to send invoice without going through sendVoucher
   */
  async sendMedia(
    to: string,
    pdfBase64: string | null,
    caption: string,
    fileName: string,
  ) {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);
    // Si el PDF no se pudo generar, al menos se envía el mensaje de texto
    if (!pdfBase64) return this.sendText(to, caption);
    const phone = this.normalizePhone(to);

    try {
      const data = await this.postMedia(
        cfg,
        phone,
        caption,
        Buffer.from(pdfBase64, 'base64'),
        fileName,
      );
      this.logger.log(`PDF enviado vía WhatsApp API a ${phone}`);
      return data;
    } catch (error) {
      const msg = this.errorMessage(error, 'Error enviando PDF');
      this.logger.error(`Error sendMedia: ${msg}`);
      throw new BadRequestException(
        `No se pudo enviar el comprobante por WhatsApp: ${msg}`,
      );
    }
  }

  /**
   * Send voucher/invoice file PDF to customer
   * POST /send-media via multipart/form-data
   */
  async sendVoucher(saleId: number, recipientPhone?: string) {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);
    const company = cfg.company;

    // Find sale and customer
    const sale = await this.saleRepo.findOne({
      where: { id: saleId },
      relations: { customer: true, items: true },
    });

    if (!sale) {
      throw new BadRequestException(
        `Comprobante con ID ${saleId} no encontrado`,
      );
    }

    const phoneToUse = recipientPhone || sale.customer?.phone;
    if (!phoneToUse) {
      throw new BadRequestException(
        'El cliente no tiene un número telefónico registrado',
      );
    }

    const cleanPhone = phoneToUse.replace(/\D/g, '');
    const localPhone =
      cleanPhone.length === 11 && cleanPhone.startsWith('51')
        ? cleanPhone.slice(2)
        : cleanPhone;
    if (localPhone.length !== 9) {
      throw new BadRequestException('El celular debe tener 9 dígitos');
    }
    const phone = `51${localPhone}`;

    // Se guarda antes de enviar: el dato sirve aunque WhatsApp esté caído.
    // Consumidor final es un registro compartido y no debe quedarse con un número.
    const customer = sale.customer;
    if (customer && customer.nit !== 'CF' && customer.phone !== localPhone) {
      await this.customerRepo.update(customer.id, { phone: localPhone });
    }

    // Generate PDF Buffer
    const pdfBuffer = await this.whatsappAdapter.generateReceiptPdfBuffer(
      sale,
      company,
    );
    const fileName = `${sale.invoiceNumber || 'COMPROBANTE'}.pdf`;

    const isNota = sale.documentType === 'nota_venta';
    const docLabel = isNota
      ? 'Nota de Venta'
      : sale.documentType === 'factura'
        ? 'Factura Electrónica'
        : 'Boleta Electrónica';
    const custName = sale.customer?.name || 'Cliente';
    const totalStr = Number(sale.totalAmount || 0).toFixed(2);
    const caption = `*${company?.nombreComercial || company?.razonSocial || 'EMPRESA'}*\nEstimado(a) *${custName}*, adjuntamos su *${docLabel}* N° ${sale.invoiceNumber}.\n\n• Total: S/ ${totalStr}\n¡Gracias por su preferencia!`;

    try {
      const data = await this.postMedia(
        cfg,
        phone,
        caption,
        pdfBuffer,
        fileName,
      );
      return {
        success: true,
        message: `Comprobante ${sale.invoiceNumber} enviado con éxito a ${phone}`,
        apiResponse: data,
      };
    } catch (error) {
      const msg = this.errorMessage(
        error,
        'Error al enviar comprobante por WhatsApp',
      );
      this.logger.error(`Error enviando comprobante #${saleId}: ${msg}`);
      throw new BadRequestException(
        `Falló el envío del comprobante por WhatsApp: ${msg}`,
      );
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Bandeja de entrada, plantillas y estadísticas (intermediario con la API de
  // WhatsApp: la API Key nunca sale al navegador)
  // ─────────────────────────────────────────────────────────────────────────

  private async apiCall<T = any>(
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    {
      params,
      data,
      timeout = 15000,
    }: {
      params?: Record<string, unknown>;
      data?: unknown;
      timeout?: number;
    } = {},
  ): Promise<T> {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);
    try {
      const res = await axios.request<T>({
        method,
        url: `${cfg.baseUrl}${path}`,
        params,
        data,
        headers: {
          ...this.headers(cfg),
          ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        timeout,
      });
      return res.data;
    } catch (error) {
      throw new BadRequestException(
        this.errorMessage(error, 'Error al comunicarse con la API de WhatsApp'),
      );
    }
  }

  /** Teléfono local (9 dígitos) → cliente de SGLLPOS, para mostrar su nombre en los chats */
  private async customersByPhone(): Promise<
    Map<string, { id: number; name: string }>
  > {
    const customers = await this.customerRepo.find({
      select: { id: true, name: true, phone: true },
    });
    const map = new Map<string, { id: number; name: string }>();
    for (const c of customers) {
      const digits = (c.phone || '').replace(/\D/g, '');
      if (digits.length >= 9)
        map.set(digits.slice(-9), { id: c.id, name: c.name });
    }
    return map;
  }

  async getChats(search?: string) {
    const data = await this.apiCall<{ unread: number; chats: any[] }>(
      'get',
      '/chats',
      {
        params: { search: search || '', limit: 100 },
      },
    );
    const customers = await this.customersByPhone();
    return {
      unread: data.unread || 0,
      chats: (data.chats || []).map((c) => {
        const customer = c.phone
          ? customers.get(String(c.phone).slice(-9))
          : undefined;
        return {
          ...c,
          customerId: customer?.id ?? null,
          customerName: customer?.name ?? null,
        };
      }),
    };
  }

  async getChatMessages(jid: string, before?: number) {
    const data = await this.apiCall<any>(
      'get',
      `/chats/${encodeURIComponent(jid)}/messages`,
      {
        params: { limit: 100, ...(before ? { before } : {}) },
      },
    );
    const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null;
    const customer = phone
      ? (await this.customersByPhone()).get(phone.slice(-9))
      : undefined;
    return {
      ...data,
      customerId: customer?.id ?? null,
      customerName: customer?.name ?? null,
    };
  }

  async replyToChat(jid: string, message: string) {
    if (!message?.trim()) throw new BadRequestException('Escribe un mensaje');
    return this.apiCall('post', `/chats/${encodeURIComponent(jid)}/send`, {
      data: { message },
    });
  }

  async markChatRead(jid: string) {
    return this.apiCall('post', `/chats/${encodeURIComponent(jid)}/read`, {
      data: {},
    });
  }

  /** Archivo de un mensaje (imagen, audio, documento) */
  async getMessageMedia(
    id: string,
  ): Promise<{ buffer: Buffer; contentType: string; disposition: string }> {
    const cfg = await this.getCompanyConfig();
    const missing = this.missingConfig(cfg);
    if (missing) throw new BadRequestException(missing);
    try {
      const res = await axios.get<ArrayBuffer>(
        `${cfg.baseUrl}/messages/${encodeURIComponent(id)}/media`,
        {
          headers: this.headers(cfg),
          responseType: 'arraybuffer',
          timeout: 60000,
        },
      );
      return {
        buffer: Buffer.from(res.data),
        contentType: String(
          res.headers['content-type'] || 'application/octet-stream',
        ),
        disposition: String(res.headers['content-disposition'] || 'inline'),
      };
    } catch (error) {
      const err = error as AxiosError<ArrayBuffer>;
      let msg = 'El archivo ya no está disponible';
      try {
        if (err.response?.data)
          msg =
            JSON.parse(Buffer.from(err.response.data).toString()).error || msg;
      } catch {
        /* respuesta no JSON */
      }
      throw new BadRequestException(msg);
    }
  }

  getTemplates() {
    return this.apiCall('get', '/templates');
  }
  createTemplate(body: { name: string; body: string }) {
    return this.apiCall('post', '/templates', {
      data: { name: body?.name, body: body?.body },
    });
  }
  updateTemplate(id: string, body: { name: string; body: string }) {
    return this.apiCall('put', `/templates/${encodeURIComponent(id)}`, {
      data: { name: body?.name, body: body?.body },
    });
  }
  deleteTemplate(id: string) {
    return this.apiCall('delete', `/templates/${encodeURIComponent(id)}`);
  }

  getStats(days = 30) {
    return this.apiCall('get', '/stats', {
      params: { days: Math.min(Math.max(Number(days) || 30, 1), 365) },
    });
  }

  /**
   * Get contacts list from local customer table
   */
  async getContacts() {
    const customers = await this.customerRepo.find({
      order: { name: 'ASC' },
    });
    return customers.map((c) => ({
      id: c.id,
      name: c.name,
      nit: c.nit,
      phone: c.phone,
      email: c.email,
      address: c.address,
      hasPhone: !!(c.phone && c.phone.replace(/\D/g, '').length >= 9),
    }));
  }
}
