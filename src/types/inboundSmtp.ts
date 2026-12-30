declare module 'smtp-server' {
  interface SMTPServerSession {
    inboxId?: string;
    virtualEmailId?: string;
    isVirtualEmail?: boolean;
    isAnonymous?: boolean;
    isBounce?: boolean;
    bounceEmailSendId?: string;
    supportReplyAddress?: string;
    /** Set when the email is for our own address, e.g. support@mailvoidr.com. */
    supportInbox?: string;
  }
}

export {};
