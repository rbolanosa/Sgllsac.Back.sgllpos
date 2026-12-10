/**
 * Columnas de la API de consulta DNI/RUC en company_settings. Idempotente:
 * corre en la migración local y en el arranque de Vercel (allí no corren migraciones).
 */
export async function ensureDocLookupSchema(conn: { query: (sql: string, p?: any[]) => Promise<any> }): Promise<void> {
  const columns: [string, string][] = [
    ['doc_lookup_api_url', 'VARCHAR(300) NULL'],
    ['doc_lookup_api_key', 'VARCHAR(500) NULL'],
  ];
  for (const [column, definition] of columns) {
    const res = await conn.query(
      `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'company_settings' AND COLUMN_NAME = ?`,
      [column],
    );
    // mysql2 devuelve [rows, fields]; QueryRunner devuelve rows
    const rows = Array.isArray(res?.[0]) ? res[0] : res;
    if (Number(rows?.[0]?.total) > 0) continue;
    try {
      await conn.query(`ALTER TABLE \`company_settings\` ADD COLUMN \`${column}\` ${definition}`);
    } catch (err: any) {
      if (err?.code !== 'ER_DUP_FIELDNAME') throw err;
    }
  }
}
