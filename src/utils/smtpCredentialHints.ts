export function isSandboxUsername(username: string): boolean {
  return username.startsWith('smtp_') || username.startsWith('inbox_');
}

export function isLiveUsername(username: string): boolean {
  return username.startsWith('live_');
}

export function sandboxCredentialsOnLivePortMessage(): string {
  return (
    'Invalid username or password. Sandbox/test inbox credentials (smtp_* or inbox_*) must use port 587, not port 2525. ' +
    'Port 2525 is for live sending with live_* credentials — see Dashboard → SMTP → Test tab.'
  );
}

export function liveCredentialsOnSandboxPortMessage(): string {
  return (
    'Invalid username or password. Live sending credentials (live_*) must use port 2525, not port 587. ' +
    'Port 587 is for sandbox/test inbox capture — see Dashboard → SMTP → Live tab.'
  );
}
