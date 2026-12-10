import { PrismaClient } from '@prisma/client';
import { getDatabaseUrl } from './config';

const rawUrl = getDatabaseUrl();

// Neon Serverless fix: Ensure pooled connection is always used and clean incompatible parameters
let cleanUrl = rawUrl.replace('&channel_binding=require', '').replace('channel_binding=require&', '');
if (cleanUrl.includes('ep-orange-paper-bcwcy672.') && !cleanUrl.includes('ep-orange-paper-bcwcy672-pooler.')) {
  cleanUrl = cleanUrl.replace('ep-orange-paper-bcwcy672.', 'ep-orange-paper-bcwcy672-pooler.');
}

export const prisma = new PrismaClient({
  datasources: {
    db: {
      url: cleanUrl,
    },
  },
});

