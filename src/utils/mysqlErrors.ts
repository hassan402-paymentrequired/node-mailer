export function isUnknownColumn(error: unknown, column: string): boolean {
  const err = error as { code?: string; errno?: number; message?: string };
  const message = typeof err?.message === 'string' ? err.message : '';
  const unknown =
    err?.code === 'ER_BAD_FIELD_ERROR' ||
    err?.errno === 1054 ||
    /unknown column/i.test(message);

  return unknown && message.toLowerCase().includes(column.toLowerCase());
}

export function isUnknownTable(error: unknown, table: string): boolean {
  const err = error as { code?: string; errno?: number; message?: string };
  const message = typeof err?.message === 'string' ? err.message : '';

  return (err?.code === 'ER_NO_SUCH_TABLE' || err?.errno === 1146) && message.includes(table);
}
