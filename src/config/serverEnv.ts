import '../loadEnv';

function parseBoolEnv(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

function parsePortList(value: string | undefined, fallback: number[] = []): number[] {
  if (!value?.trim()) {
    return fallback;
  }

  const ports = value
    .split(',')
    .map((part) => parseInt(part.trim(), 10))
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);

  return [...new Set(ports)];
}

const smtpOutboundPort = parseInt(process.env.SMTP_OUTBOUND_PORT || '2525', 10);

export const serverEnv = {
  httpPort: parseInt(process.env.HTTP_PORT || '3030', 10),
  smtpPort: parseInt(process.env.SMTP_PORT || '587', 10),
  smtpInboundEnabled: parseBoolEnv(process.env.SMTP_INBOUND_ENABLED),
  smtpInboundPort: parseInt(process.env.SMTP_INBOUND_PORT || '25', 10),
  smtpOutboundEnabled: parseBoolEnv(process.env.SMTP_OUTBOUND_ENABLED),
  smtpOutboundPort,
  smtpOutboundAltPorts: parsePortList(process.env.SMTP_OUTBOUND_ALT_PORTS, []).filter(
    (port) => port !== smtpOutboundPort,
  ),
  internalRelayPort: parseInt(process.env.INTERNAL_RELAY_PORT || '3001', 10),
  // Same value as Laravel's MAILVOIDR_EXPRESS_INTERNAL_SECRET.
  internalRelaySecret: process.env.INTERNAL_RELAY_SECRET || '',
  // Off: browsers without a valid live-update pass may still join by user ID (insecure, rollout only).
  realtimeRequirePass: parseBoolEnv(process.env.REALTIME_REQUIRE_PASS),
  smtpPorts: parsePortList(process.env.SMTP_SANDBOX_PORTS, []),
};
