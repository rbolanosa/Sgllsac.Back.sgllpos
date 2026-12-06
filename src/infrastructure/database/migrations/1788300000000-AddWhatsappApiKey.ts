import { MigrationInterface, QueryRunner } from 'typeorm';

/** API key que entrega el administrador de la API de WhatsApp (cabecera x-api-key). */
export class AddWhatsappApiKey1788300000000 implements MigrationInterface {
  name = 'AddWhatsappApiKey1788300000000';

  private async hasColumn(queryRunner: QueryRunner): Promise<boolean> {
    const rows = await queryRunner.query(
      `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'company_settings' AND COLUMN_NAME = 'whatsapp_api_key'`,
    );
    return Number(rows?.[0]?.total) > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasColumn(queryRunner)) return;
    await queryRunner.query(
      'ALTER TABLE `company_settings` ADD COLUMN `whatsapp_api_key` VARCHAR(200) NULL',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner))) return;
    await queryRunner.query(
      'ALTER TABLE `company_settings` DROP COLUMN `whatsapp_api_key`',
    );
  }
}
