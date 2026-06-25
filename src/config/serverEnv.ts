import '../loadEnv';

function parseBoolEnv(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

export const serverEnv = {
  httpPort: parseInt(process.env.HTTP_PORT || '3030', 10),
  smtpPort: parseInt(process.env.SMTP_PORT || '2525', 10),
  smtpInboundEnabled: parseBoolEnv(process.env.SMTP_INBOUND_ENABLED),
  smtpInboundPort: parseInt(process.env.SMTP_INBOUND_PORT || '25', 10),
  smtpOutboundEnabled: parseBoolEnv(process.env.SMTP_OUTBOUND_ENABLED),
  smtpOutboundPort: parseInt(process.env.SMTP_OUTBOUND_PORT || '587', 10),
  internalRelayPort: parseInt(process.env.INTERNAL_RELAY_PORT || '3001', 10),
};
