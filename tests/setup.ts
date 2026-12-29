import { vi } from 'vitest'

// Check both URLs before loading a real database client, including tests that
// do not need to override DATABASE_URL themselves.
if (process.env.TEST_DATABASE_URL || process.env.runPrismaTests === 'true') {
  const url = new URL(process.env.TEST_DATABASE_URL || 'about:blank')
  if (process.env.TEST_DATABASE_URL !== process.env.DATABASE_URL ||
      url.protocol !== 'mysql:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !/^\/[A-Za-z0-9_]+_test$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('Integration tests require matching local MySQL URLs for a dedicated *_test database')
  }
}

// Mock environment variables
vi.stubEnv('SYSTEM_FROM_ADDRESS', 'system@example.com')
vi.stubEnv('TRANSACTIONAL_CONFIGURATION_SET_NAME', 'test-config-set')
vi.stubEnv('NEWSLETTER_CONFIGURATION_SET_NAME', 'newsletter-config-set')
vi.stubEnv('NODE_ENV', 'test')
vi.stubEnv('LOG_LEVEL', 'silent')

// Mock AWS SDK
vi.mock('@aws-sdk/client-sesv2', () => ({
  SendEmailCommand: vi.fn(),
  SendBulkEmailCommand: vi.fn(),
}))

vi.mock('@aws-sdk/client-sqs', () => ({
  SendMessageCommand: vi.fn(),
  DeleteMessageCommand: vi.fn(),
  DeleteMessageBatchCommand: vi.fn(),
  ReceiveMessageCommand: vi.fn(),
  MessageSystemAttributeName: {
    ApproximateReceiveCount: 'ApproximateReceiveCount',
    SentTimestamp: 'SentTimestamp',
  },
}))

// Mock Prisma
vi.mock('@/lib/db', () => ({
  prisma: {
    systemMails: {
      create: vi.fn(),
    },
    newsletterMessages: {
      count: vi.fn(),
    },
    newsletterBatch: {
      create: vi.fn(),
      findUnique: vi.fn(),
    },
    newsletterNotifications: {
      create: vi.fn(),
    },
    newsletterErrors: {
      create: vi.fn(),
    },
  },
  createNewsletterBatchEntry: vi.fn(),
  createNewsletterEntry: vi.fn(),
  createNewsletterErrorEntry: vi.fn(),
  getNewsletterContent: vi.fn(),
  getNewsletterSentRecipients: vi.fn(),
}))

// Mock AWS helpers
vi.mock('@/lib/awsHelper', () => ({
  sesSystemClient: vi.fn(() => ({
    send: vi.fn(),
  })),
  sesNewsletterClient: vi.fn(() => ({
    send: vi.fn(),
  })),
  sqsClient: vi.fn(() => ({
    send: vi.fn(),
  })),
  QUEUE_URL: {
    NEWSLETTER: 'https://sqs.us-east-1.amazonaws.com/123456789/newsletter-queue',
  },
}))

// Mock logger
vi.mock('@/lib/logger', () => ({
  default: {
    child: vi.fn(() => ({
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    })),
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}))

// Mock services
vi.mock('@/service/newsletter-service', () => ({
  addNewsletterToQueue: vi.fn(),
  validateAndSend: vi.fn(),
}))

vi.mock('@/service/transaction-email-service', () => ({
  sendSystemMail: vi.fn(),
}))

vi.mock('@/service/stats-service', () => ({
  getNewsletterUsage: vi.fn(),
}))
