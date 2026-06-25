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

function headerValue(headers: ParsedEmail['headers'], key: string): string | null {
  const match = headers.find((h) => h.key.toLowerCase() === key.toLowerCase());
  return match?.value ?? null;
}

function analyzeSpam(parsedEmail: ParsedEmail): {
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
  const spammySubject = /\b(free|winner|urgent|act now|click here|limited time)\b/i.test(subject);
  rules.push({
    id: 'SUBJECT',
    description: spammySubject ? 'Subject contains common spam phrases' : 'Subject looks clean',
    points: spammySubject ? 2.0 : 0,
    status: spammySubject ? 'fail' : 'pass',
  });
  if (spammySubject) score += 2.0;

  const html = parsedEmail.htmlBody ?? '';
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

  const missingAlt = imageCount > 0 && (html.match(/<img[^>]+alt=/gi) ?? []).length < imageCount;
  rules.push({
    id: 'IMG_ALT',
    description: missingAlt ? 'Some images missing alt text' : 'Image alt text present',
    points: missingAlt ? 0.5 : 0,
    status: missingAlt ? 'warn' : 'pass',
  });
  if (missingAlt) score += 0.5;

  const rating = score >= 5 ? 'fail' : score >= 2 ? 'warning' : 'pass';

  return {
    score: Math.min(10, Math.round(score * 10) / 10),
    rating,
    rules,
  };
}

function analyzeHtml(parsedEmail: ParsedEmail): {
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

  if (!hasViewport && usesFlex) {
    issues.push({
      element: 'head',
      client: 'Mobile clients',
      message: 'Missing viewport meta for responsive layouts',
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

  const checks: HtmlCheck[] = [
    { client: 'Apple Mail', platform: 'desktop', support_score: usesGrid ? 82 : 97, status: usesGrid ? 'warn' : 'pass' },
    { client: 'Gmail', platform: 'web', support_score: usesGrid ? 78 : 92, status: usesGrid ? 'warn' : 'pass' },
    { client: 'Outlook', platform: 'desktop', support_score: usesFlex || usesWebFonts ? 84 : 93, status: usesFlex ? 'warn' : 'pass' },
    { client: 'Gmail Android', platform: 'mobile', support_score: hasViewport ? 91 : 85, status: hasViewport ? 'pass' : 'warn' },
    { client: 'Outlook iOS', platform: 'mobile', support_score: usesTables ? 94 : 88, status: 'pass' },
    { client: 'Yahoo Mail', platform: 'web', support_score: 89, status: 'pass' },
  ];

  const supportScore =
    checks.reduce((sum, check) => sum + check.support_score, 0) / checks.length;

  const layoutPenalty = usesGrid ? 8 : usesFlex ? 3 : 0;
  const adjustedScore = Math.max(0, Math.min(100, supportScore - layoutPenalty - issues.length));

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
