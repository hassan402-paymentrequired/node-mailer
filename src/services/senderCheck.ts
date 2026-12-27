import { authenticate } from 'mailauth';

export type SenderCheck =
  | { result: 'genuine'; from: string }
  | { result: 'unproven' }
  /** Their DNS did not answer. Worth trying again. */
  | { result: 'unknown' };

interface Envelope {
  ip: string;
  helo: string;
  sender: string;
  /** The address this email was delivered to. */
  recipient: string;
}

type Resolver = (name: string, type: string) => Promise<unknown>;

/** Proves that an email really comes from its From address, with SPF, DKIM and DMARC. */
export async function checkSender(raw: Buffer, { recipient, ...envelope }: Envelope, resolver?: Resolver): Promise<SenderCheck> {
  const { dkim, spf, dmarc } = await authenticate(raw, {
    ...envelope,
    mta: process.env.SMTP_HOSTNAME || 'app.mailvoidr.com',
    disableArc: true,
    disableBimi: true,
    ...(resolver ? { resolver } : {}),
  });

  // Two From lines could show one person and prove another.
  if (dkim.fromFields !== 1 || dkim.fromSyntax !== 'valid' || dkim.headerFrom?.length !== 1) {
    return { result: 'unproven' };
  }

  const from = dkim.headerFrom[0].toLowerCase();
  const domain = from.split('@').pop() ?? '';
  const policy = dmarc ? dmarc.status.result : 'none';
  const results = dkim.results ?? [];
  const signatures = results.map(({ status }) => status);

  // A signature over only part of the text would let anyone add words below it.
  // One that leaves out our address would let anyone resend a genuine email written to someone else.
  const signed = results.some(({ status, signingHeaders }) =>
    status.result === 'pass' && !!status.aligned && !status.underSized
    && (signingHeaders?.headers ?? []).some((line) => /^(to|cc)\s*:/i.test(line) && line.toLowerCase().includes(recipient)));
  const spfDomain = spf ? (spf.domain ?? '').toLowerCase() : '';
  const sameDomain = spfDomain === domain || spfDomain.endsWith(`.${domain}`) || (dmarc && !!dmarc.alignment?.spf?.result);
  const allowedServer = !!spf && spf.status.result === 'pass' && sameDomain;

  // Small domains often have no DMARC record. One of the two checks for the same domain is enough either way.
  if (['pass', 'none'].includes(policy) && (signed || allowedServer)) {
    return { result: 'genuine', from };
  }

  const failedLookup = [policy, spf ? spf.status.result : '', ...signatures.map((status) => status.result)].includes('temperror');

  return { result: failedLookup ? 'unknown' : 'unproven' };
}
