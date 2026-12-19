export function isSandboxUsername(username: string): boolean {
  return ['mailvoidr_test_', 'smtp_', 'inbox_'].some((prefix) => username.startsWith(prefix));
}

export function isLiveUsername(username: string): boolean {
  return ['mailvoidr_live_', 'live_'].some((prefix) => username.startsWith(prefix));
}

export function sandboxCredentialsOnLivePortMessage(): string {
  return (
    'Invalid username or password. Sandbox/test inbox credentials (mailvoidr_test_…) must use port 587, not port 2525. ' +
    'Port 2525 is for live sending with mailvoidr_live_… credentials — see Dashboard → SMTP → Test tab.'
  );
}

export function liveCredentialsOnSandboxPortMessage(): string {
  return (
    'Invalid username or password. Live sending credentials (mailvoidr_live_…) must use port 2525, not port 587. ' +
    'Port 587 is for sandbox/test inbox capture — see Dashboard → SMTP → Live tab.'
  );
}
