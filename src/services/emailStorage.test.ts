import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { ParsedEmail } from '../types/email';

const rows: Record<string, unknown>[] = [];
const trx = Object.assign((table: string) => ({ insert: async (row: Record<string, unknown>) => { rows.push({ table, ...row }); } }), {
  commit: async () => undefined,
  rollback: async () => undefined,
});
jest.mock('../config/database', () => ({ __esModule: true, default: { transaction: async () => trx } }));

it('never lets the name of an attachment choose where it is saved', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'attachments-'));
  const folder = path.join(root, 'a', 'b', 'attachments');
  process.env.ATTACHMENTS_PATH = folder;
  const { default: storage } = await import('./emailStorage');
  const names = ['a/../../../../evil.js', '../evil.js', '/etc/evil.js', 'report.pdf'];

  await storage.storeEmailForVirtualAddress({
    messageId: '<1@x.test>', from: 'a@x.test', to: 'b@x.test', headers: [], rawEmail: '', size: 1,
    attachments: names.map((filename) => ({ filename, contentType: 'text/plain', size: 2, content: Buffer.from('hi') })),
  } as unknown as ParsedEmail, 've1');

  const saved = rows.filter(({ table }) => table === 'attachments');
  expect(saved.map(({ filename }) => filename)).toEqual(names);
  saved.forEach(({ storage_path }) => expect(path.dirname(String(storage_path))).toBe(folder));
  await expect(fs.readdir(folder)).resolves.toHaveLength(names.length);
  await expect(fs.readdir(root)).resolves.toEqual(['a']);
  await fs.rm(root, { recursive: true });
});
