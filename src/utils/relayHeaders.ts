import type { OutboundHeader } from '../types/outbound';
import { forwardableHeaders } from './forwardableHeaders';

const EXPLICIT_LIST_HEADERS: { header: string; fields: string[] }[] = [
  { header: 'List-Unsubscribe', fields: ['list_unsubscribe', 'listUnsubscribe'] },
  { header: 'List-Unsubscribe-Post', fields: ['list_unsubscribe_post', 'listUnsubscribePost'] },
  { header: 'List-ID', fields: ['list_id', 'listId'] },
];

function headerValue(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const cleaned = value.replace(/\r\n|\n|\r/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();

  return cleaned === '' ? null : cleaned;
}

function addHeader(collected: Map<string, OutboundHeader>, key: string, value: unknown): void {
  const name = key.trim();
  const cleaned = headerValue(value);

  if (!name || !cleaned) {
    return;
  }

  collected.set(name.toLowerCase(), { key: name, value: cleaned });
}

function addMapped(collected: Map<string, OutboundHeader>, headers: unknown): void {
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }

      const record = entry as Record<string, unknown>;
      const key = record.key ?? record.name;

      if (typeof key !== 'string') {
        continue;
      }

      addHeader(collected, key, record.value);
    }

    return;
  }

  if (!headers || typeof headers !== 'object') {
    return;
  }

  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        addHeader(collected, key, item);
      }

      continue;
    }

    addHeader(collected, key, value);
  }
}

/**
 * Headers the Laravel relay may attach. A `headers` map (or `{key,value}` list)
 * is merged with explicit list-unsubscribe fields. Explicit fields win when both
 * are present. Blocked trace/auth headers are dropped.
 */
export function headersFromRelayBody(body: Record<string, unknown> | null | undefined): OutboundHeader[] {
  const collected = new Map<string, OutboundHeader>();

  addMapped(collected, body?.headers);

  for (const spec of EXPLICIT_LIST_HEADERS) {
    for (const field of spec.fields) {
      if (body && field in body && body[field] != null) {
        addHeader(collected, spec.header, body[field]);
      }
    }
  }

  return forwardableHeaders([...collected.values()]);
}
