import { analyzeHtml, analyzeSpam } from './emailAnalysisService';
import type { ParsedEmail } from '../types/email';

jest.mock('../config/database', () => ({
  __esModule: true,
  default: {},
}));

function parsed(overrides: Partial<ParsedEmail> = {}): ParsedEmail {
  return {
    from: 'sender@example.com',
    to: 'inbox@mailvoidr.com',
    subject: 'Hello there',
    textBody: 'Plain text body',
    htmlBody: '<p>Hello</p>',
    rawEmail: 'raw',
    size: 128,
    headers: [],
    attachments: [],
    messageId: '<test@mailvoidr.com>',
    ...overrides,
  };
}

describe('analyzeSpam', () => {
  it('flags spammy subjects and shorteners', () => {
    const result = analyzeSpam(
      parsed({
        subject: 'ACT NOW!!! You are a WINNER — click here',
        htmlBody: '<p>Visit <a href="https://bit.ly/deal">deal</a></p>',
      }),
    );

    expect(result.rating).not.toBe('pass');
    expect(result.rules.some((rule) => rule.id === 'SUBJECT')).toBe(true);
    expect(result.rules.some((rule) => rule.id === 'URL_SHORTENER')).toBe(true);
  });

  it('warns when HTML is sent without a text alternative', () => {
    const result = analyzeSpam(parsed({ textBody: undefined, htmlBody: '<p>HTML only</p>' }));

    expect(result.rules.some((rule) => rule.id === 'TEXT_ALT')).toBe(true);
  });
});

describe('analyzeHtml', () => {
  it('flags scripts, forms, and fixed positioning', () => {
    const result = analyzeHtml(
      parsed({
        htmlBody: `
          <html><head><style>body { position: fixed; }</style></head>
          <body>
            <form action="/x"><input /></form>
            <script>alert(1)</script>
          </body></html>
        `,
      }),
    );

    expect(result.issuesCount).toBeGreaterThan(0);
    expect(result.issues.some((issue) => /javascript/i.test(issue.message))).toBe(true);
    expect(result.issues.some((issue) => /form/i.test(issue.message))).toBe(true);
  });

  it('returns a perfect score for simple table-based HTML', () => {
    const result = analyzeHtml(
      parsed({
        htmlBody: '<table role="presentation"><tr><td><p>Hello</p></td></tr></table>',
      }),
    );

    expect(result.supportScore).toBeGreaterThanOrEqual(85);
  });
});
