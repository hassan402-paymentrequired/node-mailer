import { verifyRealtimePass } from './realtimePass';

// Same fixed pass as server/tests/Unit/Api/V1/Realtime/RealtimePassTest.php.
const PASS = 'eyJzdWIiOiIxMiIsImV4cCI6MjAwMDAwMDMwMH0.SWVgAv2LOobTKz0mAOPS-f4rLVO-VK_-jQ3Dg5RMgI4';
const SECRET = 'test-relay-secret';
const NOW = 2000000000;

describe('verifyRealtimePass', () => {
  it('accepts a pass issued by the API', () => {
    expect(verifyRealtimePass(PASS, SECRET, NOW)).toBe('12');
  });

  it('rejects an expired pass', () => {
    expect(verifyRealtimePass(PASS, SECRET, NOW + 300)).toBeNull();
  });

  it('rejects a pass edited to name another user', () => {
    const forged = Buffer.from(JSON.stringify({ sub: '13', exp: NOW + 300 })).toString('base64url');
    expect(verifyRealtimePass(`${forged}.${PASS.split('.')[1]}`, SECRET, NOW)).toBeNull();
  });

  it('rejects the wrong secret, a missing secret and malformed input', () => {
    expect(verifyRealtimePass(PASS, 'other', NOW)).toBeNull();
    expect(verifyRealtimePass(PASS, '', NOW)).toBeNull();
    for (const bad of [undefined, null, 12, {}, '', '12', '.', 'a.b.c', `${PASS}.x`]) {
      expect(verifyRealtimePass(bad, SECRET, NOW)).toBeNull();
    }
  });
});
