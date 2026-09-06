import { applyEmailTracking } from './emailTrackingService';

const baseUrl = 'https://track.test/t';
const signingKey = 'test-signing-key';

describe('applyEmailTracking', () => {
  it('injects an open pixel before closing body', () => {
    const html = applyEmailTracking('01TEST', '<html><body><p>Hi</p></body></html>', {
      trackOpens: true,
      trackClicks: false,
      baseUrl,
      signingKey,
    });

    expect(html).toContain('https://track.test/t/o/');
    expect(html).toContain('</body></html>');
    expect(html.indexOf('/t/o/')).toBeLessThan(html.indexOf('</body>'));
  });

  it('wraps trackable links for click tracking', () => {
    const html = applyEmailTracking('01TEST', '<p>Hello</p><a href="https://example.com/page">Go</a>', {
      trackOpens: false,
      trackClicks: true,
      baseUrl,
      signingKey,
    });

    expect(html).toContain('https://track.test/t/c/');
    expect(html).not.toContain('href="https://example.com/page"');
  });

  it('skips mailto and tracking URLs', () => {
    const html = applyEmailTracking(
      '01TEST',
      '<a href="mailto:hi@example.com">Mail</a><a href="https://track.test/t/c/existing">Track</a>',
      {
        trackOpens: false,
        trackClicks: true,
        baseUrl,
        signingKey,
      },
    );

    expect(html).toContain('href="mailto:hi@example.com"');
    expect(html).toContain('href="https://track.test/t/c/existing"');
  });

  it('only wraps http/https links, skipping other schemes like ftp', () => {
    const html = applyEmailTracking(
      '01TEST',
      '<a href="ftp://files.example.com/x">FTP</a><a href="https://example.com/page">Go</a>',
      {
        trackOpens: false,
        trackClicks: true,
        baseUrl,
        signingKey,
      },
    );

    expect(html).toContain('href="ftp://files.example.com/x"');
    expect(html).toContain('https://track.test/t/c/');
    expect(html).not.toContain('href="https://example.com/page"');
  });

  it('returns html unchanged when tracking is disabled', () => {
    const source = '<p>Plain</p>';

    expect(
      applyEmailTracking('01TEST', source, {
        trackOpens: false,
        trackClicks: false,
        baseUrl,
        signingKey,
      }),
    ).toBe(source);
  });
});
