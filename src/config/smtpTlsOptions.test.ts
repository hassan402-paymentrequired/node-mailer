import fs from 'fs';
import { loadSmtpTlsOptions } from './smtpTlsOptions';

jest.mock('fs');

const readFileSync = fs.readFileSync as jest.Mock;

describe('loadSmtpTlsOptions', () => {
  const env = { ...process.env };

  beforeEach(() => {
    readFileSync.mockReset().mockImplementation((path: string) => Buffer.from(`contents of ${path}`));
    delete process.env.SMTP_STARTTLS;
    delete process.env.SMTP_TLS_KEY_PATH;
    delete process.env.SMTP_TLS_CERT_PATH;
    delete process.env.SMTP_TLS_CA_PATH;
  });

  afterAll(() => {
    process.env = env;
  });

  it('uses the production Let\'s Encrypt certificate by default', () => {
    const options = loadSmtpTlsOptions();

    expect(readFileSync).toHaveBeenCalledWith('/etc/letsencrypt/live/app.mailvoidr.com/privkey.pem');
    expect(String(options.cert)).toBe('contents of /etc/letsencrypt/live/app.mailvoidr.com/fullchain.pem');
    expect(String(options.ca)).toBe('contents of /etc/letsencrypt/live/app.mailvoidr.com/fullchain.pem');
    expect(options.disabledCommands).toBeUndefined();
  });

  it('reads paths from env when set', () => {
    process.env.SMTP_TLS_KEY_PATH = '/certs/key.pem';
    process.env.SMTP_TLS_CERT_PATH = '/certs/cert.pem';

    const options = loadSmtpTlsOptions();

    expect(String(options.key)).toBe('contents of /certs/key.pem');
    expect(String(options.ca)).toBe('contents of /certs/cert.pem');
  });

  it('turns STARTTLS off when SMTP_STARTTLS=false', () => {
    process.env.SMTP_STARTTLS = 'false';

    expect(loadSmtpTlsOptions()).toEqual({ disabledCommands: ['STARTTLS'] });
    expect(readFileSync).not.toHaveBeenCalled();
  });

  it('disables STARTTLS instead of crashing when the files are missing', () => {
    readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    expect(loadSmtpTlsOptions()).toEqual({ disabledCommands: ['STARTTLS'] });
  });
});
