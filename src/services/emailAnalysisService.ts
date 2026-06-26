import db from '../config/database';
import type { ParsedEmail } from '../types/email';
import logger from '../utils/logger';
import { ulid } from 'ulid';

type SpamRule = {
  id: string;
  description: string;
  points: number;
  status: 'pass' | 'warn' | 'fail';
};

type HtmlCheck = {
  client: string;
  platform: 'desktop' | 'mobile' | 'web';
  support_score: number;
  status: 'pass' | 'warn' | 'fail';
};

type HtmlIssue = {
  element: string;
  client: string;
  message: string;
  status: 'warn' | 'fail';
};

const URL_SHORTENER_PATTERN = /\bhttps?:\/\/(?:bit\.ly|t\.co|goo\.gl|tinyurl\.com|ow\.ly|is\.gd)\//i;

function headerValue(headers: ParsedEmail['headers'], key: string): string | null {
  const match = headers.find((h) => h.key.toLowerCase() === key.toLowerCase());
  return match?.value ?? null;
}

function uppercaseRatio(value: string): number {
  const letters = value.replace(/[^A-Za-z]/g, '');
  if (!letters) return 0;
  const uppercase = letters.replace(/[^A-Z]/g, '').length;
  return uppercase / letters.length;
}

export function analyzeSpam(parsedEmail: ParsedEmail): {
  score: number;
  rating: 'pass' | 'warning' | 'fail';
  rules: SpamRule[];
} {
  const rules: SpamRule[] = [];
  let score = 0;

  const authResults = headerValue(parsedEmail.headers, 'authentication-results') ?? '';
  const receivedSpf = headerValue(parsedEmail.headers, 'received-spf') ?? '';

  const hasSpf = /spf=pass/i.test(authResults) || /pass/i.test(receivedSpf);
  rules.push({
    id: 'SPF',
    description: hasSpf ? 'SPF authentication passed' : 'No SPF pass found',
    points: hasSpf ? 0 : 1.5,
    status: hasSpf ? 'pass' : 'warn',
  });
  if (!hasSpf) score += 1.5;

  const hasDkim = /dkim=pass/i.test(authResults);
  rules.push({
    id: 'DKIM',
    description: hasDkim ? 'DKIM signature verified' : 'No DKIM pass found',
    points: hasDkim ? 0 : 1.0,
    status: hasDkim ? 'pass' : 'warn',
  });
  if (!hasDkim) score += 1.0;

  const hasDmarc = /dmarc=pass/i.test(authResults);
  rules.push({
    id: 'DMARC',
    description: hasDmarc ? 'DMARC alignment passed' : 'No DMARC pass found',
    points: hasDmarc ? 0 : 0.5,
    status: hasDmarc ? 'pass' : 'warn',
  });
  if (!hasDmarc) score += 0.5;

  const subject = parsedEmail.subject ?? '';
  const spammySubject = /\b(free|winner|urgent|act now|click here|limited time|congratulations)\b/i.test(subject);
  rules.push({
    id: 'SUBJECT',
    description: spammySubject ? 'Subject contains common spam phrases' : 'Subject looks clean',
    points: spammySubject ? 2.0 : 0,
    status: spammySubject ? 'fail' : 'pass',
  });
  if (spammySubject) score += 2.0;

  const shoutySubject = subject.length >= 8 && uppercaseRatio(subject) >= 0.75;
  rules.push({
    id: 'SUBJECT_CASE',
    description: shoutySubject ? 'Subject is mostly uppercase' : 'Subject casing looks normal',
    points: shoutySubject ? 1.0 : 0,
    status: shoutySubject ? 'warn' : 'pass',
  });
  if (shoutySubject) score += 1.0;

  const excessivePunctuation = (subject.match(/!/g) ?? []).length >= 3;
  rules.push({
    id: 'SUBJECT_PUNCT',
    description: excessivePunctuation ? 'Subject uses excessive exclamation marks' : 'Subject punctuation looks fine',
    points: excessivePunctuation ? 1.0 : 0,
    status: excessivePunctuation ? 'warn' : 'pass',
  });
  if (excessivePunctuation) score += 1.0;

  const html = parsedEmail.htmlBody ?? '';
  const text = parsedEmail.textBody ?? '';
  const htmlOnly = html.trim() !== '' && text.trim() === '';
  rules.push({
    id: 'TEXT_ALT',
    description: htmlOnly ? 'HTML message has no plain-text alternative' : 'Plain-text alternative present',
    points: htmlOnly ? 0.75 : 0,
    status: htmlOnly ? 'warn' : 'pass',
  });
  if (htmlOnly) score += 0.75;

  const linkCount = (html.match(/<a\s/gi) ?? []).length;
  const imageCount = (html.match(/<img\s/gi) ?? []).length;
  const heavyLinks = linkCount > 20;
  rules.push({
    id: 'LINK_DENSITY',
    description: heavyLinks ? `High link count (${linkCount})` : `Link count acceptable (${linkCount})`,
    points: heavyLinks ? 1.5 : 0,
    status: heavyLinks ? 'warn' : 'pass',
  });
  if (heavyLinks) score += 1.5;

  const hasShortener = URL_SHORTENER_PATTERN.test(html) || URL_SHORTENER_PATTERN.test(text);
  rules.push({
    id: 'URL_SHORTENER',
    description: hasShortener ? 'Contains URL shortener links' : 'No URL shorteners detected',
    points: hasShortener ? 1.25 : 0,
    status: hasShortener ? 'warn' : 'pass',
  });
  if (hasShortener) score += 1.25;

  const missingAlt = imageCount > 0 && (html.match(/<img[^>]+alt=/gi) ?? []).length < imageCount;
  rules.push({
    id: 'IMG_ALT',
    description: missingAlt ? 'Some images missing alt text' : 'Image alt text present',
    points: missingAlt ? 0.5 : 0,
    status: missingAlt ? 'warn' : 'pass',
  });
  if (missingAlt) score += 0.5;

  const hiddenPreheader = /display\s*:\s*none/i.test(html) && html.replace(/<[^>]+>/g, '').trim().length > 240;
  rules.push({
    id: 'HIDDEN_TEXT',
    description: hiddenPreheader ? 'Large hidden text block detected' : 'No suspicious hidden text',
    points: hiddenPreheader ? 1.5 : 0,
    status: hiddenPreheader ? 'warn' : 'pass',
  });
  if (hiddenPreheader) score += 1.5;

  const rating = score >= 5 ? 'fail' : score >= 2 ? 'warning' : 'pass';

  return {
    score: Math.min(10, Math.round(score * 10) / 10),
    rating,
    rules,
  };
}

export function analyzeHtml(parsedEmail: ParsedEmail): {
  supportScore: number;
  issuesCount: number;
  checks: HtmlCheck[];
  issues: HtmlIssue[];
} {
  const html = parsedEmail.htmlBody ?? '';
  const issues: HtmlIssue[] = [];

  if (!html.trim()) {
    return {
      supportScore: 100,
      issuesCount: 0,
      checks: [],
      issues: [],
    };
  }

  const usesFlex = /display\s*:\s*flex/i.test(html);
  const usesGrid = /display\s*:\s*grid/i.test(html);
  const usesWebFonts = /@font-face|fonts\.googleapis/i.test(html);
  const usesTables = /<table/i.test(html);
  const hasViewport = /name=["']viewport["']/i.test(html);
  const externalImages = (html.match(/<img[^>]+src=["']https?:\/\//gi) ?? []).length;
  const hasScript = /<script\b/i.test(html);
  const hasForm = /<form\b/i.test(html);
  const usesFixedPosition = /position\s*:\s*(fixed|absolute)/i.test(html);
  const wideTable = /<table[^>]+width=["']?(?:6[5-9]\d|[7-9]\d{2}|\d{4,})/i.test(html);
  const externalStylesheet = /<link[^>]+rel=["']stylesheet["']/i.test(html);

  if (hasScript) {
    issues.push({
      element: 'script',
      client: 'All clients',
      message: 'JavaScript is stripped or blocked in most email clients',
      status: 'fail',
    });
  }

  if (hasForm) {
    issues.push({
      element: 'form',
      client: 'Gmail / Outlook',
      message: 'HTML forms are not supported in major email clients',
      status: 'fail',
    });
  }

  if (usesFlex) {
    issues.push({
      element: 'body',
      client: 'Outlook Windows',
      message: 'Flexbox has limited support in Outlook desktop',
      status: 'warn',
    });
  }

  if (usesGrid) {
    issues.push({
      element: 'body',
      client: 'Gmail',
      message: 'CSS grid is not supported in many email clients',
      status: 'fail',
    });
  }

  if (usesWebFonts) {
    issues.push({
      element: 'head',
      client: 'Outlook',
      message: 'Web fonts may fall back to system fonts',
      status: 'warn',
    });
  }

  if (externalStylesheet) {
    issues.push({
      element: 'head',
      client: 'Gmail',
      message: 'External stylesheets are often removed by webmail clients',
      status: 'warn',
    });
  }

  if (!hasViewport && (usesFlex || usesGrid)) {
    issues.push({
      element: 'head',
      client: 'Mobile clients',
      message: 'Missing viewport meta for responsive layouts',
      status: 'warn',
    });
  }

  if (usesFixedPosition) {
    issues.push({
      element: 'body',
      client: 'Outlook / Gmail',
      message: 'Fixed or absolute positioning is unreliable in email clients',
      status: 'warn',
    });
  }

  if (wideTable) {
    issues.push({
      element: 'table',
      client: 'Mobile clients',
      message: 'Tables wider than ~640px may overflow on small screens',
      status: 'warn',
    });
  }

  if (externalImages > 5) {
    issues.push({
      element: 'img',
      client: 'Corporate filters',
      message: `${externalImages} remote images may be blocked by default`,
      status: 'warn',
    });
  }

  if (!usesTables && html.length > 500) {
    issues.push({
      element: 'layout',
      client: 'Outlook',
      message: 'Complex non-table layouts often break in Outlook desktop',
      status: 'warn',
    });
  }

  const checks: HtmlCheck[] = [
    { client: 'Apple Mail', platform: 'desktop', support_score: usesGrid || hasScript ? 78 : 97, status: usesGrid || hasScript ? 'warn' : 'pass' },
    { client: 'Gmail', platform: 'web', support_score: usesGrid || hasForm ? 72 : 92, status: usesGrid || hasForm ? 'warn' : 'pass' },
    { client: 'Outlook', platform: 'desktop', support_score: usesFlex || usesWebFonts || !usesTables ? 80 : 93, status: usesFlex || !usesTables ? 'warn' : 'pass' },
    { client: 'Gmail Android', platform: 'mobile', support_score: hasViewport ? 91 : 84, status: hasViewport ? 'pass' : 'warn' },
    { client: 'Outlook iOS', platform: 'mobile', support_score: usesTables ? 94 : 86, status: usesTables ? 'pass' : 'warn' },
    { client: 'Yahoo Mail', platform: 'web', support_score: hasScript ? 82 : 89, status: hasScript ? 'warn' : 'pass' },
  ];

  const supportScore =
    checks.reduce((sum, check) => sum + check.support_score, 0) / checks.length;

  const layoutPenalty = usesGrid ? 10 : usesFlex ? 4 : 0;
  const riskPenalty = (hasScript ? 12 : 0) + (hasForm ? 8 : 0) + (usesFixedPosition ? 3 : 0);
  const adjustedScore = Math.max(0, Math.min(100, supportScore - layoutPenalty - riskPenalty - issues.length));

  return {
    supportScore: Math.round(adjustedScore * 10) / 10,
    issuesCount: issues.length,
    checks,
    issues,
  };
}

class EmailAnalysisService {
  async analyzeAndStore(emailId: string, parsedEmail: ParsedEmail): Promise<void> {
    try {
      const spam = analyzeSpam(parsedEmail);
      const html = analyzeHtml(parsedEmail);

      await db('email_analyses').insert({
        id: ulid(),
        email_id: emailId,
        status: 'completed',
        spam_score: spam.score,
        spam_rating: spam.rating,
        spam_rules: JSON.stringify(spam.rules),
        html_support_score: html.supportScore,
        html_issues_count: html.issuesCount,
        html_checks: JSON.stringify(html.checks),
        html_issues: JSON.stringify(html.issues),
        analyzed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      });

      logger.info('Email analysis stored', {
        emailId,
        spamScore: spam.score,
        htmlSupportScore: html.supportScore,
        htmlIssues: html.issuesCount,
      });
    } catch (error) {
      logger.error('Failed to store email analysis', { emailId, error });

      try {
        await db('email_analyses').insert({
          id: ulid(),
          email_id: emailId,
          status: 'failed',
          created_at: new Date(),
          updated_at: new Date(),
        });
      } catch (insertError) {
        logger.error('Failed to record analysis failure', { emailId, insertError });
      }
    }
  }
}

export default new EmailAnalysisService();
