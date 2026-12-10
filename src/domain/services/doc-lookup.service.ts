import {
  BadRequestException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { CompanySettingsEntity } from '../entities/company-settings.entity';

const SINGLETON_ID = 1;
export const DEFAULT_DOC_LOOKUP_URL = 'https://apibusquedarucdni.vercel.app';
const TIMEOUT_MS = 8_000;
const ENC_PREFIX = 'enc:v1:';

export type DocType = 'DNI' | 'RUC';

/** Resultado normalizado, igual para DNI y RUC */
export interface DocLookupResult {
  tipo: DocType;
  numero: string;
  nombre: string;
  direccion: string;
  estado: string | null;
  condicion: string | null;
  ubigeo: string | null;
  /** Aviso si el RUC no está ACTIVO o HABIDO */
  advertencia: string | null;
  fuente: string | null;
  consultasHoy: number | null;
}

/** Clave de cifrado: DOC_LOOKUP_SECRET o, si no existe, JWT_SECRET. */
function encryptionKey(): Buffer {
  const base = process.env.DOC_LOOKUP_SECRET || process.env.JWT_SECRET || 'change-me';
  return createHash('sha256').update(`doc-lookup:${base}`).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ENC_PREFIX + [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64')).join(':');
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith(ENC_PREFIX)) return stored;
  try {
    const [iv, tag, ct] = stored.slice(ENC_PREFIX.length).split(':').map((p) => Buffer.from(p, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null; // cambió el secreto del servidor: hay que volver a ingresar la key
  }
}

/** Solo el inicio: `ck_QRRp…` */
export function maskKey(key: string): string {
  return `${key.slice(0, 7)}…`;
}

function normalizeUrl(url?: string | null): string {
  const clean = (url || '').trim().replace(/\/+$/, '');
  return clean || DEFAULT_DOC_LOOKUP_URL;
}

const ERRORS: Record<number, string> = {
  400: 'El número de documento no es válido.',
  401: 'La API key de consulta DNI/RUC no es válida. Revísala en Configuración → Empresa.',
  403: 'La API key de consulta DNI/RUC está desactivada. Contacta a tu proveedor.',
  404: 'No se encontraron datos para ese documento.',
  429: 'Se alcanzó el límite diario de consultas DNI/RUC. Inténtalo mañana o amplía tu plan.',
  503: 'El servicio de consulta DNI/RUC no está disponible por el momento. Inténtalo en unos minutos.',
};

@Injectable()
export class DocLookupService {
  private readonly logger = new Logger(DocLookupService.name);

  constructor(
    @InjectRepository(CompanySettingsEntity)
    private readonly repo: Repository<CompanySettingsEntity>,
  ) {}

  private async loadRow() {
    return this.repo.findOne({
      where: { id: SINGLETON_ID },
      select: { id: true, ruc: true, docLookupApiUrl: true, docLookupApiKey: true },
    });
  }

  /** Lo que el navegador puede ver: nunca la key completa */
  async getConfig() {
    const row = await this.loadRow();
    const key = decryptSecret(row?.docLookupApiKey);
    return {
      configured: !!key,
      keyPreview: key ? maskKey(key) : null,
      // Hay algo guardado pero no se puede descifrar
      keyUnreadable: !!row?.docLookupApiKey && !key,
      apiUrl: normalizeUrl(row?.docLookupApiUrl),
      defaultUrl: DEFAULT_DOC_LOOKUP_URL,
    };
  }

  async saveConfig(dto: { apiKey?: string; apiUrl?: string }) {
    const row = await this.loadRow();
    if (!row) throw new BadRequestException('Primero guarda los datos de la empresa.');

    const changes: Partial<CompanySettingsEntity> = {};
    if (dto.apiUrl !== undefined) changes.docLookupApiUrl = this.validateUrl(dto.apiUrl);
    const key = dto.apiKey?.trim();
    if (key) changes.docLookupApiKey = encryptSecret(this.validateKey(key));

    if (Object.keys(changes).length) await this.repo.update(SINGLETON_ID, changes);
    return this.getConfig();
  }

  async removeKey() {
    await this.repo.update(SINGLETON_ID, { docLookupApiKey: null });
    return this.getConfig();
  }

  /** Consulta el RUC de la propia empresa. Acepta una key/URL aún no guardadas. */
  async test(dto: { apiKey?: string; apiUrl?: string }) {
    const row = await this.loadRow();
    const ruc = (row?.ruc || '').trim();
    if (!/^\d{11}$/.test(ruc)) {
      throw new BadRequestException('Guarda primero el RUC de la empresa (11 dígitos) para probar la conexión.');
    }
    const typedKey = dto.apiKey?.trim();
    const savedUrl = normalizeUrl(row?.docLookupApiUrl);
    const url = dto.apiUrl !== undefined ? this.validateUrl(dto.apiUrl) ?? DEFAULT_DOC_LOOKUP_URL : savedUrl;
    // La key guardada solo viaja a la URL guardada
    if (!typedKey && url !== savedUrl) {
      throw new BadRequestException('Para probar otra URL escribe también la API key.');
    }
    const key = typedKey ? this.validateKey(typedKey) : decryptSecret(row?.docLookupApiKey);
    if (!key) throw new BadRequestException('Escribe la API key para probar la conexión.');
    return this.request(url, key, 'RUC', ruc);
  }

  /** ¿Hay key configurada? Sin key, los formularios siguen funcionando como antes. */
  async isConfigured(): Promise<boolean> {
    return !!decryptSecret((await this.loadRow())?.docLookupApiKey);
  }

  async lookup(doc: string): Promise<DocLookupResult> {
    const numero = (doc || '').trim();
    const tipo: DocType | null = /^\d{8}$/.test(numero) ? 'DNI' : /^\d{11}$/.test(numero) ? 'RUC' : null;
    if (!tipo) throw new BadRequestException('Ingresa un DNI de 8 dígitos o un RUC de 11 dígitos.');
    if (tipo === 'RUC' && !/^(10|15|16|17|20)/.test(numero)) {
      throw new BadRequestException('El RUC debe empezar con 10, 15, 16, 17 o 20.');
    }

    const row = await this.loadRow();
    const key = decryptSecret(row?.docLookupApiKey);
    if (!key) {
      throw new HttpException(
        { statusCode: 412, code: 'NOT_CONFIGURED', message: 'La consulta DNI/RUC no está configurada. Agrega la API key en Configuración → Empresa.' },
        HttpStatus.PRECONDITION_FAILED,
      );
    }
    return this.request(normalizeUrl(row?.docLookupApiUrl), key, tipo, numero);
  }

  private async request(baseUrl: string, key: string, tipo: DocType, numero: string): Promise<DocLookupResult> {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/${tipo.toLowerCase()}/${numero}`, {
        headers: { 'x-api-key': key, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err: any) {
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      this.logger.warn(`Consulta ${tipo} falló: ${err?.message}`);
      throw new ServiceUnavailableException(
        timeout
          ? 'El servicio de consulta DNI/RUC tardó demasiado en responder. Inténtalo de nuevo.'
          : 'No se pudo conectar con el servicio de consulta DNI/RUC. Revisa la URL configurada.',
      );
    }

    const body: any = await res.json().catch(() => null);
    const consultasHoy = Number(res.headers.get('x-consultas-hoy'));

    if (!res.ok) {
      const message = ERRORS[res.status] || body?.error || `El servicio de consulta respondió con error ${res.status}.`;
      // 401/403 de la API externa no deben cerrar la sesión del usuario en SGLLPOS
      const status = res.status === 404 ? 404 : res.status === 400 ? 400 : res.status === 429 ? 429
        : res.status === 401 || res.status === 403 ? HttpStatus.BAD_GATEWAY : HttpStatus.SERVICE_UNAVAILABLE;
      throw new HttpException({ statusCode: status, code: `UPSTREAM_${res.status}`, message, detail: body?.error ?? null }, status);
    }
    if (!body || typeof body !== 'object') {
      throw new ServiceUnavailableException('El servicio de consulta DNI/RUC devolvió una respuesta inválida.');
    }

    return tipo === 'RUC' ? this.mapRuc(numero, body, consultasHoy) : this.mapDni(numero, body, consultasHoy);
  }

  private mapRuc(numero: string, b: any, consultasHoy: number): DocLookupResult {
    const estado = (b.estado ?? b.estado_contribuyente ?? null)?.toString().trim().toUpperCase() || null;
    const condicion = (b.condicion ?? b.condicion_domicilio ?? null)?.toString().trim().toUpperCase() || null;
    const avisos: string[] = [];
    if (estado && estado !== 'ACTIVO') avisos.push(`estado ${estado}`);
    if (condicion && condicion !== 'HABIDO') avisos.push(`condición ${condicion}`);
    return {
      tipo: 'RUC',
      numero: b.ruc || b.numero_documento || numero,
      nombre: (b.razon_social ?? b.razonSocial ?? b.nombre ?? '').toString().trim(),
      direccion: (b.direccion ?? b.direccion_completa ?? '').toString().replace(/\s+/g, ' ').replace(/^-$/, '').trim(),
      estado,
      condicion,
      ubigeo: b.ubigeo && b.ubigeo !== '-' ? String(b.ubigeo) : null,
      advertencia: avisos.length ? `Este RUC tiene ${avisos.join(' y ')} en SUNAT.` : null,
      fuente: b.fuente ?? null,
      consultasHoy: Number.isFinite(consultasHoy) ? consultasHoy : null,
    };
  }

  private mapDni(numero: string, b: any, consultasHoy: number): DocLookupResult {
    const fromParts = [b.first_last_name, b.second_last_name, b.first_name].filter(Boolean).join(' ');
    return {
      tipo: 'DNI',
      numero: b.document_number || numero,
      nombre: (fromParts || b.full_name || '').toString().replace(/\s+/g, ' ').trim(),
      direccion: '',
      estado: null,
      condicion: null,
      ubigeo: null,
      advertencia: null,
      fuente: b.fuente ?? null,
      consultasHoy: Number.isFinite(consultasHoy) ? consultasHoy : null,
    };
  }

  private validateKey(key: string): string {
    if (!/^ck_[A-Za-z0-9_\-]{8,200}$/.test(key)) {
      throw new BadRequestException('La API key debe empezar con "ck_" (cópiala completa desde el panel del servicio).');
    }
    return key;
  }

  private validateUrl(url: string): string | null {
    const clean = url.trim().replace(/\/+$/, '');
    if (!clean) return null; // vacío = URL por defecto
    let parsed: URL;
    try { parsed = new URL(clean); } catch {
      throw new BadRequestException('La URL del servicio no es válida.');
    }
    const local = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(local && process.env.NODE_ENV !== 'production')) {
      throw new BadRequestException('La URL del servicio debe usar https://');
    }
    return clean;
  }
}
