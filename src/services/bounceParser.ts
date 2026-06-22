import type { ParsedEmail } from '../types/email';

export interface ParsedBounce {
  statusCode: string | null;
  isHardBounce: boolean;
  recipient: string | null;
  diagnostic: string | null;
}

export function parseBounceFromEmail(parsed: ParsedEmail): ParsedBounce {
  const raw = parsed.rawEmail;
  const statusCode = extractStatusCode(raw);
  const recipient = extractBouncedRecipient(raw) ?? extractRecipientFromBody(parsed);
  const diagnostic = extractDiagnostic(raw);
  const isHardBounce = determineHardBounce(statusCode, raw, diagnostic);

  return {
    statusCode,
    isHardBounce,
    recipient: recipient ? recipient.toLowerCase() : null,
    diagnostic,
  };
}

function extractStatusCode(raw: string): string | null {
  const match = raw.match(/Status:\s*([45]\.\d+\.\d+)/i);

  return match ? match[1] : null;
}

function extractBouncedRecipient(raw: string): string | null {
  const patterns = [
    /Final-Recipient:\s*rfc822;\s*([^\s;]+)/i,
    /Original-Recipient:\s*rfc822;\s*([^\s;]+)/i,
    /X-Failed-Recipients:\s*([^\s\r\n]+)/i,
  ];

  for (const pattern of patterns) {
    const match = raw.match(pattern);

    if (match?.[1]) {
      return cleanEmail(match[1]);
    }
  }

  return null;
}

function extractRecipientFromBody(parsed: ParsedEmail): string | null {
  const body = `${parsed.textBody ?? ''}\n${parsed.htmlBody ?? ''}`;
  const match = body.match(/(?:failed|unknown|invalid)[^\n]*?([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);

  return match?.[1] ? cleanEmail(match[1]) : null;
}

function extractDiagnostic(raw: string): string | null {
  const match = raw.match(/Diagnostic-Code:\s*(.+)/i);

  return match ? match[1].trim().slice(0, 500) : null;
}

function determineHardBounce(
  statusCode: string | null,
  raw: string,
  diagnostic: string | null,
): boolean {
  if (statusCode) {
    return statusCode.startsWith('5.');
  }

  const haystack = `${raw}\n${diagnostic ?? ''}`.toLowerCase();

  if (haystack.includes('status: 4.') || haystack.includes('temporary failure')) {
    return false;
  }

  if (
    haystack.includes('status: 5.') ||
    haystack.includes('permanent failure') ||
    haystack.includes('user unknown') ||
    haystack.includes('does not exist') ||
    haystack.includes('no such user')
  ) {
    return true;
  }

  return true;
}

function cleanEmail(value: string): string {
  return value.replace(/[<>]/g, '').trim().toLowerCase();
}
