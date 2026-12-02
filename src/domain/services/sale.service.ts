import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { SaleEntity, SaleStatus, DocumentType, PaymentMethod } from '../../domain/entities/sale.entity';
import { ReceivableEntity, ReceivableInstallmentEntity } from '../../domain/entities/receivable.entity';
import { validateCreditPlan } from './credit-plan';
import { SaleItemEntity } from '../../domain/entities/sale-item.entity';
import { ProductEntity } from '../../domain/entities/product.entity';
import { ProductPresentationEntity } from '../entities/product-presentation.entity';
import { ProductBatchEntity } from '../../domain/entities/product-batch.entity';
import { CustomerEntity } from '../../domain/entities/customer.entity';
import { UserEntity } from '../../domain/entities/user.entity';
import { EstablishmentSeriesEntity } from '../../domain/entities/establishment-series.entity';
import {
  InventoryMovementEntity,
  MovementType,
  MovementReferenceType,
} from '../../domain/entities/inventory-movement.entity';
import * as crypto from 'crypto';
import { CreateSaleDto, VoidSaleDto } from '../../application/dtos/sale.dto';
import { CompanySettingsService } from './company-settings.service';
import { FacturacionAdapter } from '../../infrastructure/adapters/facturacion.adapter';
import { WhatsappAdapter } from '../../infrastructure/adapters/whatsapp.adapter';
import { WhatsappMultiService } from '../../infrastructure/services/whatsapp-multi.service';
import { CashService } from './cash.service';
import { resolveSunatUnit, stripBoxSuffix } from '../constants/sunat-units';

/**
 * Un comprobante que SUNAT aceptó (o que todavía puede aceptar) no se anula solo en el sistema:
 * para SUNAT seguiría vigente. Se anula ante SUNAT o con nota de crédito.
 */
export function sunatVoidBlock(sale: Pick<SaleEntity, 'documentType' | 'sunatStatus'>): string | null {
  if (sale.documentType === DocumentType.NOTA_VENTA) return null;
  const st = String(sale.sunatStatus || '').toUpperCase();
  if (st === 'ACEPTADO') return 'SUNAT ya aceptó este comprobante: anúlalo ante SUNAT (hasta 7 días) o emite una nota de crédito.';
  if (st === 'ENVIADO' || st === 'PENDIENTE') return 'SUNAT todavía no responde por este comprobante: consulta su estado en SUNAT antes de anularlo.';
  return null;
}

@Injectable()
export class SaleService {
  private readonly logger = new Logger(SaleService.name);
  constructor(
    @InjectRepository(SaleEntity)
    private readonly saleRepo: Repository<SaleEntity>,
    @InjectRepository(SaleItemEntity)
    private readonly saleItemRepo: Repository<SaleItemEntity>,
    @InjectRepository(ProductEntity)
    private readonly productRepo: Repository<ProductEntity>,
    @InjectRepository(CustomerEntity)
    private readonly customerRepo: Repository<CustomerEntity>,
    @InjectRepository(InventoryMovementEntity)
    private readonly movementRepo: Repository<InventoryMovementEntity>,
    private readonly dataSource: DataSource,
    private readonly companySettings: CompanySettingsService,
    private readonly facturacionAdapter: FacturacionAdapter,
    private readonly whatsappAdapter: WhatsappAdapter,
    private readonly whatsappMulti: WhatsappMultiService,
    private readonly cashService: CashService,
  ) {}

  async findAll(filters: { page?: number; limit?: number; status?: SaleStatus; from?: string; to?: string; documentType?: string; q?: string } = {}) {
    const { page = 1, limit = 30, status, from, to, documentType, q } = filters;
    const qb = this.saleRepo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.customer', 'c')
      .leftJoinAndSelect('s.items', 'i');

    if (status)       qb.andWhere('s.status = :status', { status });
    // 'sunat': todo lo electrónico, sin notas de venta
    if (documentType === 'sunat') qb.andWhere('s.documentType <> :nv', { nv: DocumentType.NOTA_VENTA });
    else if (documentType) qb.andWhere('s.documentType = :documentType', { documentType });
    if (from)         qb.andWhere('s.saleDate >= :from', { from: this.limaDayStart(from) });
    if (to)           qb.andWhere('s.saleDate < :to', { to: this.limaDayStart(to, 1) });
    if (q?.trim()) {
      // "F001-32" también encuentra F001-00000032
      const term = q.trim();
      const short = term.match(/^([A-Za-z0-9]{4})-0*(\d+)$/);
      qb.andWhere(
        '(s.invoiceNumber LIKE :q OR c.name LIKE :q OR c.nit LIKE :q OR s.invoiceNumber = :full)',
        { q: `%${term}%`, full: short ? `${short[1].toUpperCase()}-${short[2].padStart(8, '0')}` : term },
      );
    }

    const [data, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .orderBy('s.saleDate', 'DESC')
      .addOrderBy('s.id', 'DESC')
      .getManyAndCount();

    await this.syncSunatStatuses(data);

    return { data, total, page, limit };
  }

  /** Medianoche de Lima del día indicado (más N días) */
  private limaDayStart(ymd: string, addDays = 0): Date {
    const d = new Date(`${String(ymd).slice(0, 10)}T00:00:00-05:00`);
    if (isNaN(+d)) throw new BadRequestException('Fecha inválida');
    d.setUTCDate(d.getUTCDate() + addDays);
    return d;
  }

  /** Fecha YYYY-MM-DD en hora de Lima (el servidor corre en UTC). */
  private limaDate(d: Date | string): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(d));
  }

  /**
   * Consulta en APISUNAT el estado real de las boletas/facturas que siguen
   * esperando respuesta de SUNAT. Solo lee; nunca reenvía nada.
   */
  private async syncSunatStatuses(sales: SaleEntity[]): Promise<void> {
    const waiting = sales
      .filter((s) =>
        (s.documentType === DocumentType.BOLETA || s.documentType === DocumentType.FACTURA) &&
        ['ENVIADO', 'PENDIENTE'].includes(String(s.sunatStatus || '').toUpperCase()) &&
        /^[A-Z0-9]{4}-\d+$/.test(s.invoiceNumber || ''))
      .slice(0, 10);
    if (!waiting.length) return;

    const work = Promise.all(waiting.map(async (sale) => {
      try {
        const [serie, corr] = sale.invoiceNumber.split('-');
        const endpoint = sale.documentType === DocumentType.FACTURA ? '/facturas' : '/boletas';
        const res: any = await this.facturacionAdapter.get(
          `${endpoint}?serie=${serie}&correlativo=${Number(corr)}&por_pagina=5`,
        );
        const list: any[] = res?.datos?.datos ?? res?.datos ?? [];
        const item = (Array.isArray(list) ? list : []).find((d: any) => {
          const [ds, dc] = String(d.numero_completo || '').split('-');
          return ds === serie && Number(dc) === Number(corr);
        });
        const estado = String(item?.sunat?.estado || '').toLowerCase();
        if (estado !== 'aceptado' && estado !== 'rechazado') return;

        const update: Partial<SaleEntity> = {
          sunatStatus: estado === 'aceptado' ? 'ACEPTADO' : 'RECHAZADO',
          sunatMessage: item.sunat?.descripcion
            || (estado === 'aceptado' ? 'Comprobante Aceptado por SUNAT' : 'SUNAT rechazó el comprobante'),
        };
        if (item.archivos?.xml) update.xmlUrl = item.archivos.xml;
        if (item.archivos?.cdr) update.cdrUrl = item.archivos.cdr;
        if (item.archivos?.pdf) update.pdfUrl = item.archivos.pdf;
        await this.saleRepo.update(sale.id, update);
        Object.assign(sale, update);
      } catch (e: any) {
        this.logger.warn(`No se pudo consultar estado SUNAT de ${sale.invoiceNumber}: ${e?.message}`);
      }
    }));
    // La lista no debe quedar esperando si APISUNAT tarda.
    await Promise.race([work, new Promise((r) => setTimeout(r, 6000))]);
  }

  async findById(id: number): Promise<SaleEntity> {
    const sale = await this.saleRepo.findOne({
      where: { id },
      relations: { customer: true, items: { product: true }, cashier: true },
    });
    if (!sale) throw new NotFoundException(`Sale #${id} not found`);
    return sale;
  }

  async create(dto: CreateSaleDto, cashierId?: number): Promise<SaleEntity> {
    const result = await this.dataSource.transaction(async (manager) => {
      // 1. Resolve customer (default CF)
      let customerId = dto.customerId ?? null;
      if (!customerId) {
        const cf = await manager.findOne(CustomerEntity, { where: { nit: 'CF' } });
        if (cf) customerId = cf.id;
      }

      // 2. Build items and validate stock
      let totalItemsSum = 0;
      const saleItems: Partial<SaleItemEntity>[] = [];

      for (const item of dto.items) {
        const product = await manager.findOne(ProductEntity, { where: { id: item.productId } });
        if (!product) throw new NotFoundException(`Producto #${item.productId} no encontrado`);
        if (!product.isActive) throw new BadRequestException(`El producto "${product.name}" está inactivo`);

        const sellUnit   = item.sellUnit ?? 'unit';
        const disc       = item.discount ?? 0;
        const stockUnits = Number(product.stockQuantity);
        const upb        = product.hasBoxPresentation && product.unitsPerBox ? Number(product.unitsPerBox) : null;

        // ── Calcular unidades totales y subtotal según modo ─────────────────
        let totalUnitsToDeduct = 0;
        let lineTotal          = 0;
        let displayQty         = 0;
        let displayPrice       = 0;

        let itemProductName = product.name;
        let presentationId: number | null = null;
        let presentationName: string | null = null;
        let sunatUnit: string | null = null;

        if (item.presentationId) {
          // ── Presentación adicional (ej: Kilo, Paquete) ────────────────────
          const presentation = await manager.findOne(ProductPresentationEntity, {
            where: { id: item.presentationId, productId: product.id },
          });
          if (!presentation) {
            throw new BadRequestException(`La presentación ya no existe para "${product.name}"`);
          }
          const qty = Number(item.quantity ?? 0);
          if (qty <= 0) {
            throw new BadRequestException(`Debe indicar la cantidad de "${product.name} (${presentation.name})"`);
          }
          const unitsNeeded = Math.round(qty * Number(presentation.factor) * 1000) / 1000;
          if (unitsNeeded > stockUnits) {
            throw new BadRequestException(
              `Stock insuficiente para "${product.name}". ` +
              `Disponible: ${stockUnits}. Solicitado: ${unitsNeeded} (${qty} ${presentation.name}).`,
            );
          }
          const price = (item.unitPrice != null && Number(item.unitPrice) > 0)
            ? Number(item.unitPrice)
            : Number(presentation.salePrice);

          totalUnitsToDeduct = unitsNeeded;
          lineTotal          = qty * price - disc;
          displayQty         = qty;
          displayPrice       = price;
          itemProductName    = `${product.name} (${presentation.name})`;
          presentationId     = presentation.id;
          presentationName   = presentation.name;
          sunatUnit          = presentation.sunatUnit;

        } else if (sellUnit === 'box') {
          // ── Modo Caja / Saco ──────────────────────────────────────────────
          if (!upb) {
            throw new BadRequestException(
              `El producto "${product.name}" no tiene configuración de caja. ` +
              `Usa el modo de venta por unidad o configura el producto.`,
            );
          }
          const boxesToSell = Number(item.boxes ?? 0);
          if (boxesToSell <= 0) {
            throw new BadRequestException(`Debe indicar cuántas cajas vender de "${product.name}"`);
          }
          const unitsNeeded     = boxesToSell * upb;
          const availableBoxes  = Math.floor(stockUnits / upb);

          if (boxesToSell > availableBoxes) {
            throw new BadRequestException(
              `Stock insuficiente para "${product.name}" (modo caja). ` +
              `Disponibles: ${availableBoxes} caja(s) completa(s) (${stockUnits} und en total). ` +
              `Solicitadas: ${boxesToSell} caja(s).`,
            );
          }
          const boxPrice = (item.boxUnitPrice != null && Number(item.boxUnitPrice) > 0)
            ? Number(item.boxUnitPrice)
            : (product.boxSalePrice ? Number(product.boxSalePrice) : upb * Number(product.salePrice));

          totalUnitsToDeduct = unitsNeeded;
          lineTotal          = boxesToSell * boxPrice - disc;
          displayQty         = boxesToSell;
          displayPrice       = boxPrice;

          const boxLabel = product.boxUnitName || 'Caja';
          itemProductName = `${product.name} (${boxLabel})`;
          presentationName = boxLabel;

        } else if (sellUnit === 'mixed') {
          // ── Modo Mixto: Cajas + Unidades sueltas ──────────────────────────
          if (!upb) {
            throw new BadRequestException(
              `El producto "${product.name}" no tiene configuración de caja. ` +
              `Usa el modo de venta por unidad.`,
            );
          }
          const boxesToSell  = Number(item.boxes ?? 0);
          const looseUnits   = Number(item.quantity ?? 0);

          if (boxesToSell <= 0 && looseUnits <= 0) {
            throw new BadRequestException(`Debe indicar cajas y/o unidades para "${product.name}"`);
          }

          const unitsFromBoxes  = boxesToSell * upb;
          const totalUnitsNeeded = unitsFromBoxes + looseUnits;

          // Validar cajas completas disponibles
          const availableBoxes = Math.floor(stockUnits / upb);
          if (boxesToSell > availableBoxes) {
            throw new BadRequestException(
              `Stock insuficiente de cajas para "${product.name}". ` +
              `Disponibles: ${availableBoxes} caja(s). Solicitadas: ${boxesToSell} caja(s).`,
            );
          }
          // Validar unidades totales disponibles
          if (totalUnitsNeeded > stockUnits) {
            const remainUnits = stockUnits - unitsFromBoxes;
            throw new BadRequestException(
              `Stock insuficiente de unidades para "${product.name}". ` +
              `Después de descontar ${boxesToSell} caja(s), quedan ${remainUnits} und disponibles. ` +
              `Solicitaste ${looseUnits} und sueltas.`,
            );
          }

          const boxPrice = (item.boxUnitPrice != null && Number(item.boxUnitPrice) > 0)
            ? Number(item.boxUnitPrice)
            : (product.boxSalePrice ? Number(product.boxSalePrice) : upb * Number(product.salePrice));
          const unitPrice = (item.unitPrice != null && Number(item.unitPrice) > 0)
            ? Number(item.unitPrice)
            : Number(product.salePrice);

          totalUnitsToDeduct = totalUnitsNeeded;
          lineTotal          = (boxesToSell * boxPrice) + (looseUnits * unitPrice) - disc;
          displayQty         = totalUnitsNeeded; // guardamos total en und para el registro
          displayPrice       = lineTotal / displayQty;

        } else {
          // ── Modo Unidad (por defecto) ─────────────────────────────────────
          const unitsToSell = Number(item.quantity ?? 0);
          if (unitsToSell <= 0) {
            throw new BadRequestException(`Debe indicar la cantidad de unidades para "${product.name}"`);
          }
          if (unitsToSell > stockUnits) {
            const stockMsg = upb
              ? `${Math.floor(stockUnits / upb)} caja(s) + ${stockUnits % upb} und sueltas (${stockUnits} und en total)`
              : `${stockUnits} unidades`;
            throw new BadRequestException(
              `Stock insuficiente para "${product.name}". ` +
              `Disponible: ${stockMsg}. Solicitado: ${unitsToSell} und.`,
            );
          }
          const unitPrice = (item.unitPrice != null && Number(item.unitPrice) > 0)
            ? Number(item.unitPrice)
            : Number(product.salePrice);

          totalUnitsToDeduct = unitsToSell;
          lineTotal          = unitPrice * unitsToSell - disc;
          displayQty         = unitsToSell;
          displayPrice       = unitPrice;
        }

        totalItemsSum += lineTotal;

        saleItems.push({
          productId: product.id,
          productName: itemProductName,
          quantity: displayQty,
          unitPrice: displayPrice,
          taxRate: Number(product.taxRate),
          discount: disc,
          subtotal: lineTotal,
          presentationId,
          presentationName,
          sunatUnit,
          unitsDeducted: totalUnitsToDeduct,
        });

        // 3. Descontar stock en UNIDADES
        product.stockQuantity = stockUnits - totalUnitsToDeduct;
        await manager.save(product);

        // 3.1. FIFO Batch Deduction (Safely catch if no batches exist)
        try {
          let remainingToDeduct = totalUnitsToDeduct;
          const activeBatches = await manager.find(ProductBatchEntity, {
            where: { productId: product.id, isActive: true },
            order: { createdAt: 'ASC' },
          });

          for (const batch of activeBatches) {
            if (remainingToDeduct <= 0) break;
            const availableInBatch = Number(batch.currentQuantity);
            if (availableInBatch <= 0) continue;

            if (availableInBatch <= remainingToDeduct) {
              remainingToDeduct -= availableInBatch;
              batch.currentQuantity = 0;
              batch.isActive = false;
            } else {
              batch.currentQuantity = availableInBatch - remainingToDeduct;
              remainingToDeduct = 0;
            }
            await manager.save(batch);
          }
        } catch (batchErr) {
          console.warn('Advertencia al descontar de product_batches:', batchErr);
        }

        // 4. Record movement
        await manager.save(
          manager.create(InventoryMovementEntity, {
            productId: product.id,
            movementType: MovementType.OUT,
            quantity: totalUnitsToDeduct,
            referenceType: MovementReferenceType.SALE,
            notes: `Venta ${sellUnit !== 'unit' ? `(modo: ${sellUnit})` : ''}`,
            performedBy: cashierId,
          }),
        );
      }


      const discountAmount = dto.discountAmount ?? 0;
      const totalAmount = totalItemsSum - discountAmount;
      const taxAmount = (totalAmount * 18) / 118;
      const subtotal = totalAmount - taxAmount;

      const changeGiven =
        dto.amountTendered != null ? Number(dto.amountTendered) - totalAmount : null;

      let docType: DocumentType = dto.documentType ?? DocumentType.BOLETA;
      if (!dto.documentType && customerId) {
        const customer = await manager.findOne(CustomerEntity, { where: { id: customerId } });
        if (customer?.nit && customer.nit !== 'CF') {
          const cleanNit = customer.nit.replace(/\D/g, '');
          if (cleanNit.length === 11) docType = DocumentType.FACTURA;
        }
      }

      // Venta al crédito: solo con cliente identificado y en factura o nota de venta
      let creditPlan: { amount: number; dueDate: string }[] | null = null;
      if (dto.credit) {
        if (docType !== DocumentType.FACTURA && docType !== DocumentType.NOTA_VENTA) {
          throw new BadRequestException('La venta al crédito se emite con factura o nota de venta');
        }
        const debtor = customerId ? await manager.findOne(CustomerEntity, { where: { id: customerId } }) : null;
        if (!dto.customerId || !debtor || debtor.nit === 'CF') {
          throw new BadRequestException('Para vender al crédito elige al cliente');
        }
        creditPlan = validateCreditPlan(dto.credit.installments, totalAmount, this.limaDate(new Date()));
      }

      const invoiceNumber = await this.generateInvoiceNumber(manager, docType, cashierId);

      const sale = manager.create(SaleEntity, {
        invoiceNumber,
        documentType: docType,
        relatedDocumentId: null,
        creditNoteReason: null,
        customerId,
        cashierId: cashierId ?? null,
        saleDate: new Date(),
        subtotal,
        taxAmount,
        discountAmount,
        totalAmount,
        paymentMethod: creditPlan ? PaymentMethod.CREDIT : dto.paymentMethod,
        amountTendered: creditPlan ? null : dto.amountTendered ?? null,
        changeGiven: creditPlan ? null : changeGiven,
        status: SaleStatus.COMPLETED,
        notes: dto.notes ?? null,
      });
      const savedSale = await manager.save(sale);

      for (const item of saleItems) {
        item.saleId = savedSale.id;
      }
      await manager.save(SaleItemEntity, saleItems as SaleItemEntity[]);

      // La deuda queda registrada junto con la venta (misma transacción)
      if (creditPlan) {
        const receivable = await manager.save(manager.create(ReceivableEntity, {
          saleId: savedSale.id,
          customerId: customerId!,
          documentNumber: invoiceNumber,
          total: Math.round(totalAmount * 100) / 100,
          paid: 0,
          status: 'PENDIENTE',
        }));
        await manager.save(ReceivableInstallmentEntity, creditPlan.map((c, i) => manager.create(ReceivableInstallmentEntity, {
          receivableId: receivable.id, number: i + 1, dueDate: c.dueDate, amount: c.amount, paidAmount: 0, note: null,
        })));
      }

      return manager.findOne(SaleEntity, {
        where: { id: savedSale.id },
        relations: { customer: true, items: { product: true } },
      });
    });

    // Send to APISUNAT AFTER the transaction has committed (avoids lock-wait deadlock)
    if (result && (result.documentType === DocumentType.FACTURA || result.documentType === DocumentType.BOLETA)) {
      try {
        await this.sendToApisunat(result);
      } catch (sunatErr: any) {
        console.error('sendToApisunat threw unexpectedly:', sunatErr?.message);
        // Mark as rejected but do not crash the sale
        await this.saleRepo.update(result.id, {
          sunatStatus: 'RECHAZADO',
          sunatMessage: sunatErr?.message || 'Error desconocido al enviar a SUNAT',
        });
      }
    }

    // Trigger automatic WhatsApp message if customer phone is available
    const phoneToNotify = (dto as any).customerPhone || result?.customer?.phone;
    if (phoneToNotify) {
      this.whatsappAdapter.sendInvoiceMessage(result, phoneToNotify).catch((e) => {
        console.warn('Advertencia WhatsApp:', e.message);
      });
    }

    // Register movement in active cash session (if cashier has one open)
    // Al crédito no entra dinero a la caja: entra cuando el cliente abona
    if (result && cashierId && result.paymentMethod !== PaymentMethod.CREDIT) {
      // Format: F001-26 (strip leading zeros from correlativo)
      const [serie, corr] = (result.invoiceNumber || '').split('-');
      const shortNum = corr ? `${serie}-${parseInt(corr, 10)}` : (result.invoiceNumber || '');
      const customerName = result.customer?.name || '';
      const docLabel = result.documentType.toUpperCase().replace('_', ' ');
      const description = customerName
        ? `Venta ${shortNum} — ${docLabel} (${customerName})`
        : `Venta ${shortNum} — ${docLabel}`;
      this.cashService.registerSaleMovement(
        cashierId,
        result.id,
        Number(result.totalAmount),
        result.paymentMethod,
        description,
      ).catch((e) => console.warn('Advertencia caja:', e.message));
    }

    return result;
  }

  /** Cuotas de una venta al crédito, en orden (para la factura que va a SUNAT) */
  private async creditInstallmentsOf(saleId: number): Promise<{ amount: number; dueDate: string }[]> {
    const rows = await this.dataSource.getRepository(ReceivableInstallmentEntity)
      .createQueryBuilder('i')
      .innerJoin(ReceivableEntity, 'r', 'r.id = i.receivableId')
      .where('r.saleId = :saleId', { saleId })
      .andWhere('i.note IS NULL')
      .orderBy('i.number', 'ASC')
      .getMany();
    const ymd = (v: any) => (v instanceof Date
      ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
      : String(v).slice(0, 10));
    return rows.map((r) => ({ amount: Number(r.amount), dueDate: ymd(r.dueDate) }));
  }

  /** Transmit Factura or Boleta to APISUNAT service */
  private async sendToApisunat(sale: SaleEntity): Promise<any> {
    const parts = (sale.invoiceNumber || '').split('-');
    const serie = parts[0] || (sale.documentType === DocumentType.FACTURA ? 'F001' : 'B001');
    const correlativo = parts[1] ? parseInt(parts[1], 10) : undefined;

    const customer = sale.customer;
    let tipoDoc = '1';
    let numDoc = customer?.nit || '00000000';
    let razonSocial = customer?.name || 'CONSUMIDOR FINAL';

    if (sale.documentType === DocumentType.FACTURA) {
      tipoDoc = '6';
      numDoc = (customer?.nit && customer.nit.length === 11) ? customer.nit : '20252501178';
      razonSocial = customer?.name || 'CORPORACION DE SERVICIOS GENERALES G Y R S.A.';
    } else if (sale.documentType === DocumentType.BOLETA) {
      if (customer?.nit && customer.nit.length === 8) {
        tipoDoc = '1';
        numDoc = customer.nit;
      } else if (customer?.nit && customer.nit.length === 11) {
        tipoDoc = '6';
        numDoc = customer.nit;
      } else {
        tipoDoc = '0';
        numDoc = '00000000';
        razonSocial = customer?.name || 'CONSUMIDOR FINAL';
      }
    }

    const items = (sale.items || []).map((item) => {
      const unitPrice = Number(item.unitPrice);
      const qty = Number(item.quantity);
      const totalItem = Number(item.subtotal);

      // Use product's SUNAT fields (Catalogo 3 unit, Catalogo 7 IGV type)
      // resolveSunatUnit maps product.boxUnitName → Catálogo 03 code when the
      // item was sold in "box" mode (name contains the boxUnitName in parentheses).
      const sunatUnit = item.sunatUnit || resolveSunatUnit(
        item.product?.unit,
        item.product?.boxUnitName,
        item.productName,
      );

      const tipAfeIgv = item.product?.tipAfeIgv || '10';
      const taxRate = Number(item.product?.taxRate ?? 18);

      // IGV affectation group: 10-17=Gravado, 20-27=Exonerado, 30-37=Inafecto, 40=Export
      const tipCode = parseInt(tipAfeIgv, 10);
      const isGravado = tipCode >= 10 && tipCode <= 17;
      const taxFactor = isGravado ? (100 / (100 + taxRate)) : 1;

      const baseIgv = isGravado ? totalItem * taxFactor : totalItem;
      const igvAmount = isGravado ? totalItem - baseIgv : 0;
      const porcentajeIgv = isGravado ? taxRate : 0;
      const valorUnitario = isGravado ? unitPrice * taxFactor : unitPrice;

      const cleanName = stripBoxSuffix(item.productName, item.presentationName ?? item.product?.boxUnitName)
        || item.product?.name
        || 'Producto';

      return {
        codigo: item.product?.sku || item.product?.barcode || `PROD-${item.productId || 1}`,
        descripcion: cleanName,
        unidad: sunatUnit,
        cantidad: qty,
        precio_unitario: Number(unitPrice.toFixed(4)),
        mto_valor_unitario: Number(valorUnitario.toFixed(4)),
        mto_base_igv: Number(baseIgv.toFixed(4)),
        porcentaje_igv: porcentajeIgv,
        igv: Number(igvAmount.toFixed(4)),
        tip_afe_igv: tipAfeIgv,
        total_impuestos: Number(igvAmount.toFixed(4)),
        mto_valor_venta: Number(baseIgv.toFixed(4)),
      };
    });

    const fechaEmisionStr = this.limaDate(sale.saleDate);

    // Factura al crédito: SUNAT exige forma de pago "Credito" con sus cuotas
    const cuotas = sale.paymentMethod === PaymentMethod.CREDIT ? await this.creditInstallmentsOf(sale.id) : [];

    const payload = {
      tipo_documento: sale.documentType === DocumentType.FACTURA ? '01' : '03',
      serie,
      correlativo,          // Enviar el correlativo local para garantizar sincronía con SUNAT
      fecha_emision: fechaEmisionStr,
      tipo_operacion: '0101',
      tipo_moneda: 'PEN',
      forma_pago: cuotas.length ? 'Credito' : 'Contado',
      ...(cuotas.length ? {
        cuotas: cuotas.map((c) => ({ monto: Number(c.amount), fecha_pago: c.dueDate })),
        fecha_vencimiento: cuotas[cuotas.length - 1].dueDate,
      } : {}),
      cliente: {
        tipo_doc: tipoDoc,
        num_doc: numDoc,
        razon_social: razonSocial,
        direccion: customer?.address || 'LIMA - PERU',
        email: customer?.email || undefined,
        telefono: customer?.phone || undefined,
      },
      items,
      enviar_automatico: true,
    };

    const endpoint = sale.documentType === DocumentType.FACTURA ? '/facturas' : '/boletas';

    try {
      const res = await this.facturacionAdapter.post<any>(endpoint, payload);
      const datos = res?.datos || res;

      let sunatStatus = datos?.sunat?.estado || res?.estado || 'enviado';
      let sunatMessage = datos?.sunat?.descripcion || res?.mensaje || 'Comprobante registrado';
      let xmlUrl = datos?.archivos?.xml || null;
      let cdrUrl = datos?.archivos?.cdr || null;
      let pdfUrl = datos?.archivos?.pdf || null;
      let qrCode = datos?.qr_code || null;

      // APISUNAT responde 'enviado' al encolar; la respuesta real de SUNAT llega
      // después y se sincroniza en findAll (syncSunatStatuses).
      const estado = String(sunatStatus).toLowerCase();
      if (estado === 'aceptado') {
        sunatStatus = 'ACEPTADO';
        if (!sunatMessage || sunatMessage.includes('encolada') || sunatMessage.includes('registrado') || sunatMessage.includes('Beta')) {
          sunatMessage = 'Comprobante Aceptado por SUNAT';
        }
      } else if (estado === 'rechazado') {
        sunatStatus = 'RECHAZADO';
      } else {
        sunatStatus = 'ENVIADO';
        sunatMessage = 'Enviado a SUNAT, esperando respuesta';
      }

      // ── Correlativo LOCAL es INMUTABLE ──────────────────────────────────────
      // El invoiceNumber asignado en la transacción de BD nunca se sobreescribe.
      // Si SUNAT asigna un número diferente, se persiste en dteNumber como referencia
      // pero el correlativo visible en el sistema siempre refleja la secuencia local.
      let dteNumber: string | null = sale.dteNumber ?? null;
      let sunatAssigned: string | null = null;
      if (datos?.numero_completo) {
        sunatAssigned = String(datos.numero_completo);
      } else {
        const sunatSerie = datos?.serie || datos?.comprobante?.serie;
        const sunatCorr  = datos?.correlativo || datos?.comprobante?.correlativo;
        if (sunatSerie && sunatCorr) {
          sunatAssigned = `${sunatSerie}-${String(sunatCorr).padStart(8, '0')}`;
        }
      }
      // Guardar número SUNAT en dteNumber solo si es diferente al local
      if (sunatAssigned && sunatAssigned !== sale.invoiceNumber) {
        dteNumber = sunatAssigned;
        this.logger.warn(
          `SUNAT asignó número ${sunatAssigned} distinto al local ${sale.invoiceNumber}. ` +
          `Se mantiene el local y se registra el SUNAT en dteNumber.`,
        );
      }

      await this.saleRepo.update(sale.id, {
        dteNumber,
        sunatStatus,
        sunatMessage,
        xmlUrl,
        cdrUrl,
        pdfUrl,
        qrCode,
      });

      sale.sunatStatus = sunatStatus;
      sale.sunatMessage = sunatMessage;
      sale.xmlUrl = xmlUrl;
      sale.cdrUrl = cdrUrl;
      sale.pdfUrl = pdfUrl;
      sale.qrCode = qrCode;

      return res;
    } catch (err: any) {
      let errMsg = err?.response?.data?.mensaje || err?.response?.data?.message || err.message;
      if (err?.response?.data?.errores) {
        const details = Object.entries(err.response.data.errores)
          .map(([field, msgs]: [string, any]) => `${field}: ${Array.isArray(msgs) ? msgs.join(', ') : msgs}`)
          .join(' | ');
        if (details) errMsg = `${errMsg} (${details})`;
      }
      console.error('Error enviando comprobante a APISUNAT:', errMsg);
      await this.saleRepo.update(sale.id, {
        sunatStatus: 'RECHAZADO',
        sunatMessage: String(errMsg),
      });
      sale.sunatStatus = 'RECHAZADO';
      sale.sunatMessage = String(errMsg);
      return { error: errMsg };
    }
  }

  async createCreditNote(originalId: number, reason: string, description: string): Promise<SaleEntity> {
    let originalDoc: SaleEntity | null = null;

    const ncRecord = await this.dataSource.transaction(async (manager) => {
      const original = await manager.findOne(SaleEntity, {
        where: { id: originalId },
        relations: { customer: true, items: { product: true } },
      });
      if (!original) throw new NotFoundException(`Sale #${originalId} not found`);
      if (original.status !== SaleStatus.COMPLETED) {
        throw new BadRequestException('Only completed sales can have a credit note issued');
      }
      if (!['factura', 'boleta'].includes(original.documentType)) {
        throw new BadRequestException('Credit notes can only be issued for invoices (factura) or receipts (boleta)');
      }

      originalDoc = original;

      // Número secuencial de la NC usando la serie del establecimiento
      // Busca el registro de series para 'nota_credito' (FC01 o BC01 según el doc original)
      const targetTipoNC = 'nota_credito';
      let ncNumber = '';
      try {
        // Intentar obtener el establecimiento del cajero del documento original
        const origCashier = original.cashierId
          ? await manager.findOne(UserEntity, { where: { id: original.cashierId } })
          : null;
        const estabId = origCashier?.establishmentId ?? null;

        if (estabId) {
          const ncSeries = await manager.findOne(EstablishmentSeriesEntity, {
            where: { establishmentId: estabId, tipo: targetTipoNC, activo: true },
            lock: { mode: 'pessimistic_write' },
          });

          if (ncSeries?.serie) {
            let nextNum = Number(ncSeries.correlativoActual ?? 1);
            let candidate = `${ncSeries.serie.toUpperCase()}-${String(nextNum).padStart(8, '0')}`;

            // Saltar números ya usados
            for (let attempt = 0; attempt < 100; attempt++) {
              const existing = await manager.findOne(SaleEntity, { where: { invoiceNumber: candidate } });
              if (!existing) break;
              nextNum += 1;
              candidate = `${ncSeries.serie.toUpperCase()}-${String(nextNum).padStart(8, '0')}`;
            }

            ncSeries.correlativoActual = nextNum + 1;
            await manager.save(ncSeries);
            ncNumber = candidate;
          }
        }
      } catch (serieErr: any) {
        this.logger.warn(`No se pudo obtener serie NC del establecimiento: ${serieErr?.message}`);
      }

      // Fallback: si no hay serie registrada, usar timestamp compacto para garantizar unicidad
      if (!ncNumber) {
        const serieFallback = original.documentType === 'factura' ? 'FC01' : 'BC01';
        const ts = Date.now().toString(36).toUpperCase();
        ncNumber = `${serieFallback}-T${ts}`;
      }


      // El original permanece COMPLETED hasta que SUNAT acepte la NC.

      /**
       * Movimiento de inventario según Catálogo 09 SUNAT:
       *
       * CON devolución física (restaurar stock completo):
       *   01 = Anulación total de la operación
       *   02 = Anulación por error en el RUC (cancela la venta entera)
       *   06 = Devolución total de bienes
       *
       * SIN movimiento de stock (ajustes económicos o descriptivos):
       *   03 = Corrección en la descripción
       *   04 = Descuento global
       *   05 = Descuento por ítem
       *   07 = Devolución parcial de bienes  ← el sistema aún no soporta cantidades parciales
       *   08 = Bonificación (bienes adicionales ya entregados)
       *   09 = Ajuste de precio / disminución en el valor
       *   10 = Otros conceptos
       */
      const MOTIVOS_CON_DEVOLUCION_TOTAL = ['01', '02', '06'];
      const restoreStock = MOTIVOS_CON_DEVOLUCION_TOTAL.includes(reason);

      if (restoreStock) {
        for (const item of original.items) {
          if (!item.productId) continue;
          const product = await manager.findOne(ProductEntity, { where: { id: item.productId } });
          if (product) {
            const unitsToReturn = Number(item.unitsDeducted ?? item.quantity);
            product.stockQuantity = Number(product.stockQuantity) + unitsToReturn;
            await manager.save(product);
            await manager.save(
              manager.create(InventoryMovementEntity, {
                productId: product.id,
                movementType: MovementType.IN,
                quantity: unitsToReturn,
                referenceType: MovementReferenceType.SALE,
                notes: `NC ${ncNumber} — motivo ${reason} — doc. orig. ${original.invoiceNumber}`,
              }),
            );
          }
        }
      } else {
        this.logger.log(
          `NC ${ncNumber}: motivo ${reason} — sin movimiento de inventario (ajuste económico/descriptivo)`,
        );
      }

      // Create the credit note record
      const nc = manager.create(SaleEntity, {
        invoiceNumber:     ncNumber,
        documentType:      DocumentType.NOTA_CREDITO,
        relatedDocumentId: original.id,
        creditNoteReason:  `${reason}|${description}`,  // format: 'CODE|description' for reliable parsing on resend
        customerId:        original.customerId,
        cashierId:         null,
        saleDate:          new Date(),
        subtotal:          original.subtotal,
        taxAmount:         original.taxAmount,
        discountAmount:    original.discountAmount,
        totalAmount:       original.totalAmount,
        paymentMethod:     original.paymentMethod,
        amountTendered:    null,
        changeGiven:       null,
        status:            SaleStatus.COMPLETED,
        notes: `Credit note for ${original.invoiceNumber}: ${description}`,
      });
      const savedNc = await manager.save(nc);

      // Save sale items for the Credit Note
      const ncItems: SaleItemEntity[] = [];
      for (const item of original.items) {
        const ncItem = manager.create(SaleItemEntity, {
          saleId: savedNc.id,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          taxRate: item.taxRate,
          discount: item.discount,
          subtotal: item.subtotal,
        });
        ncItems.push(await manager.save(ncItem));
      }
      savedNc.items = ncItems;
      return savedNc;
    });

    // Transmit Credit Note to APISUNAT in background after transaction commits
    if (ncRecord && originalDoc) {
      try {
        await this.sendCreditNoteToApisunat(ncRecord, originalDoc, reason, description);
      } catch (err: any) {
        console.error('sendCreditNoteToApisunat threw unexpectedly:', err?.message);
        await this.saleRepo.update(ncRecord.id, {
          sunatStatus: 'RECHAZADO',
          sunatMessage: err?.message || 'Error al transmitir Nota de Crédito a SUNAT',
        });
      }
    }

    return ncRecord;
  }

  /** Transmit Credit Note (Tipo 07) to APISUNAT service */
  private async sendCreditNoteToApisunat(nc: SaleEntity, original: SaleEntity, reasonCode: string, description: string): Promise<any> {
    const parts = (nc.invoiceNumber || '').split('-');
    const serie = parts[0] || (original.documentType === DocumentType.FACTURA ? 'FC01' : 'BC01');
    const correlativo = parts[1] ? parseInt(parts[1], 10) : undefined;

    const origParts = (original.invoiceNumber || '').split('-');
    const docAfectadoSerie = origParts[0] || (original.documentType === DocumentType.FACTURA ? 'F001' : 'B001');
    const docAfectadoCorrelativo = origParts[1] ? String(parseInt(origParts[1], 10)) : '1';

    const customer = original.customer;
    let tipoDoc = '1';
    let numDoc = customer?.nit || '00000000';
    let razonSocial = customer?.name || 'CONSUMIDOR FINAL';

    if (original.documentType === DocumentType.FACTURA) {
      tipoDoc = '6';
      numDoc = (customer?.nit && customer.nit.length === 11) ? customer.nit : '20252501178';
      razonSocial = customer?.name || 'CORPORACION DE SERVICIOS GENERALES G Y R S.A.';
    } else {
      if (customer?.nit && customer.nit.length === 8) {
        tipoDoc = '1';
        numDoc = customer.nit;
      } else if (customer?.nit && customer.nit.length === 11) {
        tipoDoc = '6';
        numDoc = customer.nit;
      } else {
        tipoDoc = '0';
        numDoc = '00000000';
        razonSocial = customer?.name || 'CONSUMIDOR FINAL';
      }
    }

    const items = (original.items || []).map((item) => {
      const unitPrice = Number(item.unitPrice || 0);
      const sunatUnit = item.sunatUnit || resolveSunatUnit(
        item.product?.unit,
        item.product?.boxUnitName,
        item.productName,
      );
      const tipAfeIgv = item.product?.tipAfeIgv || '10';
      const cleanName = stripBoxSuffix(item.productName, item.presentationName ?? item.product?.boxUnitName)
        || item.product?.name
        || 'Producto';
      return {
        descripcion: cleanName,
        unidad: sunatUnit,
        cantidad: Number(item.quantity || 0),
        precio_unitario: Number(unitPrice.toFixed(4)),
        tip_afe_igv: tipAfeIgv,
      };
    });

    const fechaEmisionStr = this.limaDate(nc.saleDate);

    // reasonCode always arrives as clean code ('01'..'10') from the validated DTO
    const cleanCodMotivo = String(reasonCode || '01').padStart(2, '0');
    const cleanDesMotivo = description
      ? description.toUpperCase()
      : 'ANULACIÓN DE LA OPERACIÓN';

    const ncSerie = original.documentType === DocumentType.FACTURA ? 'FC01' : 'BC01';

    const payload: any = {
      serie: ncSerie,
      fecha_emision: fechaEmisionStr,
      tipo_moneda: 'PEN',
      doc_afectado: {
        tipo: original.documentType === DocumentType.FACTURA ? '01' : '03',
        serie: docAfectadoSerie,
        correlativo: String(docAfectadoCorrelativo),
        motivo_codigo: cleanCodMotivo,
        motivo_descripcion: cleanDesMotivo,
      },
      doc_afectado_tipo: original.documentType === DocumentType.FACTURA ? '01' : '03',
      doc_afectado_serie: docAfectadoSerie,
      doc_afectado_correlativo: String(docAfectadoCorrelativo),
      cod_motivo: cleanCodMotivo,
      des_motivo: cleanDesMotivo,
      cliente: {
        tipo_doc: tipoDoc,
        num_doc: numDoc,
        razon_social: razonSocial,
        direccion: customer?.address || 'LIMA - PERU',
      },
      items,
      enviar_automatico: true,
    };

    let res: any;
    try {
      try {
        res = await this.facturacionAdapter.post<any>('/notas-credito', payload);
      } catch (firstErr: any) {
        const msg = String(firstErr?.response?.data?.mensaje || firstErr?.response?.data?.message || '');
        if (msg.includes('Serie') || msg.includes('App\\Models\\Serie')) {
          this.logger.log(`Registrando automáticamente la serie ${payload.serie} en APISUNAT...`);
          try {
            let sucursalId = 2;
            try {
              const seriesList: any = await this.facturacionAdapter.get<any>('/series');
              const itemsList = seriesList?.datos || seriesList || [];
              if (Array.isArray(itemsList) && itemsList.length > 0) {
                sucursalId = itemsList[0]?.sucursal?.id || itemsList[0]?.sucursal_id || 2;
              }
            } catch (e) {}

            await this.facturacionAdapter.post('/series', {
              series: [
                {
                  tipo: 'nota_credito',
                  serie: payload.serie,
                  sucursal_id: sucursalId,
                },
              ],
            });
          } catch (regErr: any) {
            this.logger.warn(`No se pudo auto-registrar la serie ${payload.serie}: ${regErr?.message}`);
          }
          res = await this.facturacionAdapter.post<any>('/notas-credito', payload);
        } else {
          throw firstErr;
        }
      }

      const datos = res?.datos || res;

      let sunatStatus = datos?.sunat?.estado || res?.estado || 'pendiente';
      let sunatMessage = datos?.sunat?.descripcion || res?.mensaje || 'Nota de Crédito registrada';
      let xmlUrl = datos?.archivos?.xml || null;
      let cdrUrl = datos?.archivos?.cdr || null;
      let pdfUrl = datos?.archivos?.pdf || null;
      let qrCode = datos?.qr_code || null;

      // Si retornó enviado/pendiente sin CDR ni XML, llamamos al endpoint /enviar o /reenviar de APISUNAT para forzar procesamiento
      if ((!xmlUrl || !cdrUrl) && datos?.id) {
        try {
          this.logger.log(`Solicitando procesamiento inmediato de Nota de Crédito #${datos.id} en APISUNAT...`);
          const sendRes: any = await this.facturacionAdapter.post(`/notas-credito/${datos.id}/enviar`, {});
          const datosSend = sendRes?.datos || sendRes;
          if (datosSend?.sunat?.estado) sunatStatus = datosSend.sunat.estado;
          if (datosSend?.sunat?.descripcion) sunatMessage = datosSend.sunat.descripcion;
          if (datosSend?.archivos?.xml) xmlUrl = datosSend.archivos.xml;
          if (datosSend?.archivos?.cdr) cdrUrl = datosSend.archivos.cdr;
          if (datosSend?.archivos?.pdf) pdfUrl = datosSend.archivos.pdf;
        } catch (sendErr: any) {
          this.logger.warn(`No se pudo enviar Nota de Crédito #${datos.id} inmediatamente: ${sendErr?.message}`);
        }
      }

      const isRealAccepted = String(sunatStatus).toLowerCase() === 'aceptado' || (xmlUrl && cdrUrl);

      if (isRealAccepted) {
        sunatStatus = 'ACEPTADO';
        if (!sunatMessage || sunatMessage.includes('encolada') || sunatMessage.includes('registrado') || sunatMessage.includes('Beta')) {
          sunatMessage = 'Nota de Crédito Aceptada por SUNAT';
        }
        if (original?.id) {
          await this.saleRepo.update(original.id, { status: SaleStatus.REFUNDED });
        }
      } else {
        sunatStatus = String(sunatStatus).toUpperCase();
        if (original?.id) {
          await this.saleRepo.update(original.id, { status: SaleStatus.COMPLETED });
        }
      }

      // ── El número de la NC es el que asigna APISUNAT/SUNAT ──────────────────
      // El payload solo manda la serie, así que el número oficial lo pone APISUNAT.
      // Si no coincide con el local, se adopta el oficial: si no, el sistema muestra
      // FC01-3 mientras SUNAT tiene FC01-2.
      let ncDteNumber: string | null = nc.dteNumber ?? null;
      let ncSunatAssigned: string | null = null;
      if (datos?.serie && datos?.correlativo) {
        ncSunatAssigned = `${String(datos.serie).toUpperCase()}-${String(Number(datos.correlativo)).padStart(8, '0')}`;
      } else if (datos?.numero_completo) {
        const [s, c] = String(datos.numero_completo).split('-');
        ncSunatAssigned = s && c ? `${s.toUpperCase()}-${String(Number(c)).padStart(8, '0')}` : null;
      }
      if (ncSunatAssigned && ncSunatAssigned !== nc.invoiceNumber) {
        const holder = await this.saleRepo.findOne({ where: { invoiceNumber: ncSunatAssigned } });
        if (holder && holder.id !== nc.id && String(holder.sunatStatus).toUpperCase() !== 'RECHAZADO') {
          ncDteNumber = ncSunatAssigned;
          this.logger.error(`NC ${nc.invoiceNumber}: SUNAT asignó ${ncSunatAssigned}, que ya usa la venta #${holder.id}. Revisar a mano.`);
        } else {
          // Un rechazado nunca llegó a SUNAT: libera el número
          if (holder && holder.id !== nc.id) {
            await this.saleRepo.update(holder.id, { invoiceNumber: `${ncSunatAssigned}R${holder.id}` });
          }
          this.logger.warn(`NC ${nc.invoiceNumber} renumerada a ${ncSunatAssigned}, el número que asignó SUNAT.`);
          await this.saleRepo.update(nc.id, { invoiceNumber: ncSunatAssigned });
          nc.invoiceNumber = ncSunatAssigned;
          ncDteNumber = null;
        }
      }

      await this.saleRepo.update(nc.id, {
        dteNumber: ncDteNumber,
        sunatStatus,
        sunatMessage,
        xmlUrl,
        cdrUrl,
        pdfUrl,
        qrCode,
      });

      nc.dteNumber = ncDteNumber;
      nc.sunatStatus = sunatStatus;
      nc.sunatMessage = sunatMessage;
      nc.xmlUrl = xmlUrl;
      nc.cdrUrl = cdrUrl;
      nc.pdfUrl = pdfUrl;
      nc.qrCode = qrCode;

      return res;
    } catch (err: any) {
      let errMsg = err?.response?.data?.mensaje || err?.response?.data?.message || err.message;
      if (err?.response?.data?.errores) {
        const details = Object.entries(err.response.data.errores)
          .map(([field, msgs]: [string, any]) => `${field}: ${Array.isArray(msgs) ? msgs.join(', ') : msgs}`)
          .join(' | ');
        if (details) errMsg = `${errMsg} (${details})`;
      }
      console.error('Error enviando Nota de Crédito a APISUNAT:', errMsg);

      // Revert original sale status back to COMPLETED on failure
      if (original?.id) {
        await this.saleRepo.update(original.id, { status: SaleStatus.COMPLETED });
      }

      await this.saleRepo.update(nc.id, {
        sunatStatus: 'RECHAZADO',
        sunatMessage: String(errMsg),
      });
      nc.sunatStatus = 'RECHAZADO';
      nc.sunatMessage = String(errMsg);
      return { error: errMsg };
    }
  }

  async resendSunat(saleId: number): Promise<any> {
    const sale = await this.saleRepo.findOne({
      where: { id: saleId },
      relations: { customer: true, items: { product: true } },
    });
    if (!sale) throw new NotFoundException(`Sale #${saleId} not found`);

    const currentStatus = String(sale.sunatStatus || '').toUpperCase();

    // ── Regla 1: Comprobante ACEPTADO → no se puede reenviar nunca ────────────
    if (currentStatus === 'ACEPTADO') {
      throw new BadRequestException(
        `El comprobante ${sale.invoiceNumber} ya fue ACEPTADO por SUNAT y no puede reenviarse.`,
      );
    }

    // ── Regla 2: Solo los RECHAZADOS pueden reenviarse ────────────────────────
    if (currentStatus !== 'RECHAZADO') {
      throw new BadRequestException(
        `Solo se pueden reenviar comprobantes con estado RECHAZADO. Estado actual: ${currentStatus || 'Sin enviar'}.`,
      );
    }

    // ── Regla 3: Solo el último intento (mayor updatedAt) puede reenviarse ────
    // Puede haber varios comprobantes RECHAZADOS, pero únicamente el que se
    // intentó enviar más recientemente (mayor updatedAt) es accionable.
    const lastRejected = await this.saleRepo.findOne({
      where: { sunatStatus: 'RECHAZADO' },
      order: { updatedAt: 'DESC' },
    });

    if (lastRejected && lastRejected.id !== sale.id) {
      throw new BadRequestException(
        `Solo puede reenviarse el último comprobante rechazado (${lastRejected.invoiceNumber}). ` +
        `El comprobante ${sale.invoiceNumber} no es el último intento fallido.`,
      );
    }

    // ── Proceder con el reenvío ────────────────────────────────────────────────
    if (sale.documentType === DocumentType.NOTA_CREDITO) {
      const original = sale.relatedDocumentId
        ? await this.saleRepo.findOne({
            where: { id: sale.relatedDocumentId },
            relations: { customer: true, items: { product: true } },
          })
        : null;

      if (!original) {
        throw new BadRequestException('No se encontró el comprobante original de referencia');
      }

      // creditNoteReason stored as 'CODE|description' — extract each part separately
      const [storedCode, ...descParts] = (sale.creditNoteReason || '01|Anulación de la operación').split('|');
      const storedDesc = descParts.join('|').trim() || sale.notes || 'Anulación de la operación';
      return this.sendCreditNoteToApisunat(sale, original, storedCode.trim(), storedDesc);
    } else {
      return this.sendToApisunat(sale);
    }
  }



  /** Gets official signed XML from APISUNAT or returns generated XML fallback */
  async getXml(saleId: number): Promise<{ buffer: Buffer; filename: string }> {
    const sale = await this.saleRepo.findOne({ where: { id: saleId } });
    if (!sale) throw new NotFoundException(`Sale #${saleId} not found`);

    const filename = `${sale.invoiceNumber || 'comprobante'}.xml`;

    // 1. Fetch directly from APISUNAT API endpoint GET /facturas/:id/xml or /boletas/:id/xml or /notas-credito/:id/xml
    const endpointPrefix = sale.documentType === DocumentType.FACTURA
      ? '/facturas'
      : sale.documentType === DocumentType.NOTA_CREDITO
        ? '/notas-credito'
        : '/boletas';

    try {
      const xmlRes: any = await this.facturacionAdapter.get(`${endpointPrefix}/${sale.id}/xml`);
      if (xmlRes) {
        const content = typeof xmlRes === 'string' ? xmlRes : (xmlRes.xml || xmlRes.contenido || JSON.stringify(xmlRes));
        return { buffer: Buffer.from(content, 'utf-8'), filename };
      }
    } catch (e) {
      this.logger.warn(`Could not fetch XML from APISUNAT endpoint: ${e.message}`);
    }

    throw new NotFoundException('No se pudo obtener el XML firmado de SUNAT');
  }

  async fixIncorrectRefundedStatuses(): Promise<void> {
    try {
      const rejectedNcs = await this.saleRepo.find({
        where: { documentType: DocumentType.NOTA_CREDITO, sunatStatus: 'RECHAZADO' },
      });
      for (const nc of rejectedNcs) {
        if (nc.relatedDocumentId) {
          const orig = await this.saleRepo.findOne({ where: { id: nc.relatedDocumentId } });
          if (orig && orig.status === SaleStatus.REFUNDED) {
            await this.saleRepo.update(orig.id, { status: SaleStatus.COMPLETED });
          }
        }
      }
    } catch {}
  }

  async voidSale(id: number, dto: VoidSaleDto, performedBy?: number, role?: string): Promise<SaleEntity> {
    await this.companySettings.assertVoidAuthorized(dto.pin, role);

    return this.dataSource.transaction(async (manager) => {
      const sale = await manager.findOne(SaleEntity, {
        where: { id },
        relations: { items: true },
      });
      if (!sale) throw new NotFoundException(`Sale #${id} not found`);
      if (sale.status !== SaleStatus.COMPLETED) {
        throw new BadRequestException('Only completed sales can be voided');
      }
      const lock = sunatVoidBlock(sale);
      if (lock) throw new BadRequestException(lock);

      // Reverse stock
      for (const item of sale.items) {
        if (!item.productId) continue;
        const product = await manager.findOne(ProductEntity, { where: { id: item.productId } });
        if (product) {
          const unitsToReturn = Number(item.unitsDeducted ?? item.quantity);
          product.stockQuantity = Number(product.stockQuantity) + unitsToReturn;
          await manager.save(product);
          await manager.save(
            manager.create(InventoryMovementEntity, {
              productId: product.id,
              movementType: MovementType.IN,
              quantity: unitsToReturn,
              referenceType: MovementReferenceType.SALE,
              notes: `Void sale #${sale.invoiceNumber}: ${dto.reason}`,
              performedBy,
            }),
          );
        }
      }

      sale.status = SaleStatus.VOIDED;
      sale.notes = `VOIDED: ${dto.reason}${sale.notes ? ` | ${sale.notes}` : ''}`;
      return manager.save(sale);
    });
  }

  async getSalesSummary(from: string, to: string) {
    const fromDate = `${from} 00:00:00`;
    const toDate   = `${to} 23:59:59`;
    const result = await this.saleRepo
      .createQueryBuilder('s')
      .select([
        'COUNT(s.id) AS totalSales',
        'COALESCE(SUM(s.totalAmount), 0) AS totalRevenue',
        'COALESCE(SUM(s.taxAmount), 0) AS totalTax',
        'COALESCE(AVG(s.totalAmount), 0) AS avgTicket',
      ])
      .where('s.status = :status', { status: SaleStatus.COMPLETED })
      .andWhere('s.saleDate >= :fromDate AND s.saleDate <= :toDate', { fromDate, toDate })
      .getRawOne();
    return {
      totalSales: Number(result?.totalSales ?? 0),
      totalRevenue: Number(result?.totalRevenue ?? 0),
      totalTax: Number(result?.totalTax ?? 0),
      avgTicket: Number(result?.avgTicket ?? 0),
    };
  }

  /**
   * Generates the next SUNAT-compliant invoice number.
   * Resolves establishment-specific series if cashier has an assigned establishmentId.
   * Uses pessimistic_write lock on establishment_series to avoid duplicate-entry race conditions.
   * Format: {series}-{8-digit sequence number}
   */
  private async generateInvoiceNumber(manager: any, docType: DocumentType = DocumentType.BOLETA, cashierId?: number): Promise<string> {
    if (cashierId) {
      try {
        const cashier = await manager.findOne(UserEntity, { where: { id: cashierId } });
        if (cashier?.establishmentId) {
          let targetType = 'boleta';
          if (docType === DocumentType.FACTURA)    targetType = 'factura';
          if (docType === DocumentType.NOTA_VENTA) targetType = 'nota_venta';

          // Buscar y bloquear el registro de series para este establecimiento
          const localSeries = await manager.findOne(EstablishmentSeriesEntity, {
            where: { establishmentId: cashier.establishmentId, tipo: targetType, activo: true },
            lock: { mode: 'pessimistic_write' },
          });

          if (localSeries?.serie) {
            // Usar correlativo_actual como el número a emitir; avanzar si ya existe
            // (puede ocurrir cuando una transacción anterior falló y revirtió el contador)
            let nextNum = Number(localSeries.correlativoActual ?? 1);
            let candidate = `${localSeries.serie.toUpperCase()}-${String(nextNum).padStart(8, '0')}`;

            // Saltar números ya usados (máx 100 intentos para evitar bucle infinito)
            for (let attempt = 0; attempt < 100; attempt++) {
              const existing = await manager.findOne(SaleEntity, {
                where: { invoiceNumber: candidate },
              });
              if (!existing) break;
              nextNum += 1;
              candidate = `${localSeries.serie.toUpperCase()}-${String(nextNum).padStart(8, '0')}`;
            }

            // Incrementar para el próximo uso (atómico dentro de la transacción)
            localSeries.correlativoActual = nextNum + 1;
            await manager.save(localSeries);
            return candidate;
          }
        }
      } catch (err: any) {
        console.warn('Advertencia al resolver serie por establecimiento:', err?.message);
      }
    }

    if (docType === DocumentType.FACTURA)    return this.companySettings.nextInvoiceNumber('factura', manager);
    if (docType === DocumentType.NOTA_VENTA) return this.companySettings.nextInvoiceNumber('nota_venta', manager);
    return this.companySettings.nextInvoiceNumber('boleta', manager);
  }

  /** Send WhatsApp invoice message via WhatsApp Multi-Empresa API (Railway) */
  async sendWhatsappMessage(id: number, phone: string): Promise<any> {
    const sale = await this.findById(id);
    const company = await this.companySettings.get();

    // Generate PDF buffer using the existing adapter
    let pdfBase64: string | null = null;
    try {
      const pdfBuffer = await this.whatsappAdapter.generateReceiptPdfBuffer(sale, company);
      pdfBase64 = pdfBuffer.toString('base64');
    } catch (err: any) {
      this.logger.warn(`Error generando PDF para WhatsApp: ${err?.message}`);
    }

    const isNota = sale?.documentType === 'nota_venta';
    const docLabel = isNota ? 'Nota de Venta' : sale?.documentType === 'factura' ? 'Factura Electrónica' : 'Boleta Electrónica';
    const companyName = company?.nombreComercial || company?.razonSocial || '';
    const total = Number(sale?.totalAmount || 0).toFixed(2);
    const serie = sale?.invoiceNumber || 'COMPROBANTE';
    const custName = sale?.customer?.name || 'Cliente';

    const caption =
      `*${companyName}*\n` +
      `Hola *${custName}*, gracias por su compra.\n\n` +
      `• *${docLabel}:* ${serie}\n` +
      `• *Total:* S/ ${total}\n\n` +
      `¡Que tenga un excelente día!`;

    // Send via WhatsApp Multi-Empresa (Railway API)
    const result = await this.whatsappMulti.sendMedia(phone, pdfBase64, caption, `${serie}.pdf`);
    return {
      success: true,
      message: `Comprobante enviado por WhatsApp al ${phone}`,
      result,
    };
  }

  /** Generate PDF buffer for a sale receipt */
  async generatePdfBuffer(id: number): Promise<{ buffer: Buffer; fileName: string }> {
    const sale = await this.findById(id);
    const company = await this.companySettings.get();
    // Al crédito: el PDF muestra la forma de pago "Crédito" con sus cuotas
    if (sale.paymentMethod === PaymentMethod.CREDIT) {
      (sale as any).creditInstallments = await this.creditInstallmentsOf(sale.id);
    }
    const buffer = await this.whatsappAdapter.generateReceiptPdfBuffer(sale, company);
    const fileName = `${sale.invoiceNumber || 'COMPROBANTE'}.pdf`;
    return { buffer, fileName };
  }

  /** Generate secure HMAC signed token for public PDF download */
  getSecurePdfToken(saleId: number): string {
    const secret = process.env.JWT_SECRET || 'devpro-secure-pdf-secret-2026';
    const hash = crypto.createHmac('sha256', secret)
      .update(`sale-pdf-${saleId}`)
      .digest('hex')
      .substring(0, 24);
    return `sec_${saleId}_${hash}`;
  }

  /** Verify HMAC token and return saleId if valid */
  verifyPdfToken(token: string): number | null {
    try {
      const parts = token.split('_');
      if (parts.length !== 3 || parts[0] !== 'sec') return null;
      const saleId = parseInt(parts[1], 10);
      if (isNaN(saleId)) return null;
      const expected = this.getSecurePdfToken(saleId);
      if (crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
        return saleId;
      }
    } catch {
      return null;
    }
    return null;
  }
}
