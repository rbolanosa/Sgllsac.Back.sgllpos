import { MigrationInterface, QueryRunner } from 'typeorm';
import { ensureDocLookupSchema } from '../ensure-doc-lookup-schema';

/** URL y API key (cifrada) del servicio de consulta DNI/RUC. */
export class AddDocLookupApi1788400000000 implements MigrationInterface {
  name = 'AddDocLookupApi1788400000000';
  async up(q: QueryRunner): Promise<void> { await ensureDocLookupSchema(q); }
  async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `company_settings` DROP COLUMN IF EXISTS `doc_lookup_api_key`').catch(() => undefined);
    await q.query('ALTER TABLE `company_settings` DROP COLUMN IF EXISTS `doc_lookup_api_url`').catch(() => undefined);
  }
}
