import type { MetadataRoute } from 'next';

import { DOC_SOURCES } from '@/lib/doc-sources';
import { SITE_URL } from '@/lib/site';

export const dynamic = 'force-static';

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: `${SITE_URL}/`, changeFrequency: 'monthly', priority: 1 },
    { url: `${SITE_URL}/docs/`, changeFrequency: 'monthly', priority: 0.8 },
    ...DOC_SOURCES.map(d => ({ url: `${SITE_URL}/docs/${d.slug}/`, changeFrequency: 'weekly' as const, priority: 0.7 })),
  ];
}
