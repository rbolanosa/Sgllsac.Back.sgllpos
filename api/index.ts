import 'mysql2';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import express from 'express';
import mysql from 'mysql2/promise';
import { ensurePresentationsSchema, ensurePresentationCostsSchema } from '../src/infrastructure/database/ensure-presentations-schema';
import { ensureStockEntriesSchema } from '../src/infrastructure/database/ensure-stock-entries-schema';
import { ensureQuotesSchema } from '../src/infrastructure/database/ensure-quotes-schema';
import { ensureProfilesSchema } from '../src/infrastructure/database/ensure-profiles-schema';
import { ensureAuditSchema } from '../src/infrastructure/database/ensure-audit-schema';
import { ensureDocLookupSchema } from '../src/infrastructure/database/ensure-doc-lookup-schema';
import { ensureReceivablesSchema } from '../src/infrastructure/database/ensure-receivables-schema';
let cachedServer: any;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Api-Key,X-Api-Secret',
  'Access-Control-Max-Age': '86400',
};

/**
 * Corrección única (noviembre 2026): SUNAT aceptó la NC de S/ 1,796 como FC01-2,
 * pero el sistema la guardó como FC01-3. La FC01-2 local (S/ 1,511) fue rechazada y
 * nunca existió en SUNAT. Solo actúa si encuentra exactamente ese caso; después no hace nada.
 */
async function fixCreditNoteFc01_2(conn: mysql.Connection) {
  await conn.beginTransaction();
  try {
    const [rows]: any = await conn.query(
      `SELECT id FROM sales WHERE document_type = 'nota_credito'
         AND invoice_number IN ('FC01-00000003', 'FC01-3') AND ROUND(total_amount, 2) = 1796.00 FOR UPDATE`,
    );
    if (rows.length !== 1) { console.log(`[fixCreditNoteFc01_2] sin cambios: ${rows.length} NC FC01-3 de 1796`); await conn.rollback(); return; }
    const [held]: any = await conn.query(
      `SELECT id, sunat_status, ROUND(total_amount, 2) AS total FROM sales
        WHERE invoice_number IN ('FC01-00000002', 'FC01-2') FOR UPDATE`,
    );
    if (held.some((h: any) => String(h.sunat_status).toUpperCase() !== 'RECHAZADO')) { console.log(`[fixCreditNoteFc01_2] sin cambios: FC01-2 local no está rechazada (${held.map((h: any) => h.sunat_status).join(',')})`); await conn.rollback(); return; }
    for (const h of held) {
      await conn.query(`UPDATE sales SET invoice_number = ? WHERE id = ?`, [`FC01-00000002R${h.id}`, h.id]);
    }
    await conn.query(
      `UPDATE sales SET invoice_number = 'FC01-00000002', dte_number = NULL, sunat_status = 'ACEPTADO' WHERE id = ?`,
      [rows[0].id],
    );
    await conn.query(
      `UPDATE establishment_series SET correlativo_actual = 3
        WHERE UPPER(serie) = 'FC01' AND tipo = 'nota_credito' AND correlativo_actual <= 4`,
    );
    await conn.commit();
    console.log(`[fixCreditNoteFc01_2] NC #${rows[0].id} renumerada a FC01-00000002`);
  } catch (e) {
    await conn.rollback();
    throw e;
  }
}

/** Ensure critical tables exist in production DB before the app handles requests */
async function ensureProductionSchema() {
  try {
    const conn = await mysql.createConnection({
      host: process.env.DATABASE_HOST || '127.0.0.1',
      port: parseInt(process.env.DATABASE_PORT || '3306', 10),
      user: process.env.DATABASE_USER || 'root',
      password: process.env.DATABASE_PASSWORD || '',
      database: process.env.DATABASE_NAME || 'devpro_db',
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
      connectTimeout: 10000,
    });
    // Primero y aparte: company_settings se consulta en casi todo el sistema
    try {
      const [rows]: any = await conn.query(
        `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'company_settings' AND COLUMN_NAME = 'whatsapp_api_key'`,
      );
      if (Number(rows?.[0]?.total) === 0) {
        await conn.query('ALTER TABLE `company_settings` ADD COLUMN `whatsapp_api_key` VARCHAR(200) NULL');
        console.log('[ensureProductionSchema] Columna company_settings.whatsapp_api_key creada');
      }
    } catch (waErr: any) {
      console.warn('[ensureWhatsappApiKey] Warning:', waErr?.message);
    }

    try {
      await ensurePresentationsSchema(conn);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS \`product_batches\` (
          \`id\`               INT           NOT NULL AUTO_INCREMENT,
          \`product_id\`       INT           NOT NULL,
          \`supplier_id\`      INT           NULL,
          \`document_ref\`     VARCHAR(100)  NULL,
          \`cost_price\`       DECIMAL(10,4) NOT NULL DEFAULT 0,
          \`initial_quantity\` DECIMAL(10,3) NOT NULL DEFAULT 0,
          \`current_quantity\` DECIMAL(10,3) NOT NULL DEFAULT 0,
          \`expiration_date\`  DATE          NULL,
          \`is_active\`        TINYINT(1)    NOT NULL DEFAULT 1,
          \`created_at\`       DATETIME(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\`       DATETIME(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          INDEX \`IDX_batches_product_id\` (\`product_id\`),
          CONSTRAINT \`FK_product_batches_product\`
            FOREIGN KEY (\`product_id\`) REFERENCES \`products\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`FK_product_batches_supplier\`
            FOREIGN KEY (\`supplier_id\`) REFERENCES \`suppliers\`(\`id\`) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS \`cash_sessions\` (
          \`id\`               INT           NOT NULL AUTO_INCREMENT,
          \`cashier_id\`       INT           NOT NULL,
          \`establishment_id\` INT           NULL,
          \`status\`           ENUM('open','closed') NOT NULL DEFAULT 'open',
          \`opening_amount\`   DECIMAL(12,2) NOT NULL DEFAULT 0,
          \`expected_amount\`  DECIMAL(12,2) NOT NULL DEFAULT 0,
          \`closing_amount\`   DECIMAL(12,2) NULL,
          \`difference\`       DECIMAL(12,2) NULL,
          \`closing_notes\`    TEXT          NULL,
          \`opened_at\`        TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`closed_at\`        TIMESTAMP     NULL,
          \`created_at\`       DATETIME(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\`       DATETIME(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          INDEX \`IDX_cash_sessions_cashier\` (\`cashier_id\`),
          INDEX \`IDX_cash_sessions_status\` (\`status\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await conn.query(`
        CREATE TABLE IF NOT EXISTS \`cash_movements\` (
          \`id\`             INT           NOT NULL AUTO_INCREMENT,
          \`session_id\`     INT           NOT NULL,
          \`type\`           ENUM(
            'opening','sale_cash','sale_card','sale_transfer',
            'sale_yape','sale_mixed','withdrawal','deposit',
            'expense','refund','closing'
          ) NOT NULL,
          \`amount\`         DECIMAL(12,2) NOT NULL DEFAULT 0,
          \`description\`    VARCHAR(300)  NULL,
          \`reference_id\`   INT           NULL,
          \`payment_method\` VARCHAR(50)   NULL,
          \`created_by\`     INT           NULL,
          \`created_at\`     DATETIME(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          INDEX \`IDX_cash_movements_session\` (\`session_id\`),
          CONSTRAINT \`FK_cash_movements_session\`
            FOREIGN KEY (\`session_id\`) REFERENCES \`cash_sessions\`(\`id\`) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Al final y aparte: si fallara, no afecta a las tablas anteriores
      try {
        await ensureStockEntriesSchema(conn);
      } catch (seErr: any) {
        console.warn('[ensureStockEntriesSchema] Warning:', seErr?.message);
      }
      try {
        await ensurePresentationCostsSchema(conn);
      } catch (pcErr: any) {
        console.warn('[ensurePresentationCostsSchema] Warning:', pcErr?.message);
      }
      try {
        await ensureProfilesSchema(conn);
      } catch (pfErr: any) {
        console.warn('[ensureProfilesSchema] Warning:', pfErr?.message);
      }
      try {
        await ensureAuditSchema(conn);
      } catch (auErr: any) {
        console.warn('[ensureAuditSchema] Warning:', auErr?.message);
      }
      try {
        await ensureDocLookupSchema(conn);
      } catch (dlErr: any) {
        console.warn('[ensureDocLookupSchema] Warning:', dlErr?.message);
      }
      try {
        await ensureReceivablesSchema(conn);
      } catch (rcErr: any) {
        console.warn('[ensureReceivablesSchema] Warning:', rcErr?.message);
      }
      try {
        await ensureQuotesSchema(conn);
      } catch (qErr: any) {
        console.warn('[ensureQuotesSchema] Warning:', qErr?.message);
      }
      try {
        await fixCreditNoteFc01_2(conn);
      } catch (ncErr: any) {
        console.warn('[fixCreditNoteFc01_2] Warning:', ncErr?.message);
      }
    } finally {
      await conn.end();
    }
  } catch (schemaErr: any) {
    // Log but never block startup — the table may already exist or SSL config differs
    console.warn('[ensureProductionSchema] Warning:', schemaErr?.message);
  }
}


async function bootstrapServer() {
  if (!cachedServer) {
    // Create missing tables before NestJS initializes repositories
    await ensureProductionSchema();

    const { AppModule } = await import('../src/app.module');
    const expressApp = express();
    const app = await NestFactory.create(
      AppModule,
      new ExpressAdapter(expressApp),
      { logger: ['error', 'warn', 'log'] },
    );

    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

    app.enableCors({
      origin: '*',
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Api-Key', 'X-Api-Secret'],
    });

    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );

    await app.init();
    cachedServer = expressApp;
  }
  return cachedServer;
}

export default async (req: any, res: any) => {
  // Always reply to CORS preflight immediately — before NestJS boots
  // This prevents CORS errors during cold starts and long DB bootstrap
  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.url === '/api/ping' || req.url === '/ping') {
    return res.status(200).json({ status: 'ok', message: 'Vercel Serverless Function is running' });
  }

  try {
    const server = await bootstrapServer();
    return server(req, res);
  } catch (err: any) {
    return res.status(500).json({
      error: 'Serverless Nest Error',
      message: err?.message || String(err),
      stack: err?.stack,
    });
  }
};
