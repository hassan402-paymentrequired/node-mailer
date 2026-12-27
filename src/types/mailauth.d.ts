/** The parts of mailauth we use. The package has no types of its own. */
declare module 'mailauth' {
  interface CheckStatus {
    result: string;
    aligned?: string | false;
    /** Bytes at the end that the signature does not cover. */
    underSized?: number;
  }

  export function authenticate(
    message: Buffer,
    options: {
      ip: string;
      helo: string;
      sender: string;
      mta: string;
      disableArc?: boolean;
      disableBimi?: boolean;
      resolver?: (name: string, type: string) => Promise<unknown>;
    },
  ): Promise<{
    dkim: { headerFrom?: string[]; fromFields?: number; fromSyntax?: string; results?: { status: CheckStatus; signingHeaders?: { headers: string[] } }[] };
    spf: { domain?: string; status: CheckStatus } | false;
    dmarc: { status: CheckStatus; alignment?: { spf?: { result?: string | false } } } | false;
  }>;
}
