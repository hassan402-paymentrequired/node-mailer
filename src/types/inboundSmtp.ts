declare module 'smtp-server' {
  interface SMTPServerSession {
    inboxId?: string;
    virtualEmailId?: string;
    isVirtualEmail?: boolean;
    isAnonymous?: boolean;
    isBounce?: boolean;
    bounceEmailSendId?: string;
    supportReplyAddress?: string;
  }
}

export {};
