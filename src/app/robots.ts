import type { MetadataRoute } from 'next'
import { SITE } from '@/lib/site'

// Public pages can be indexed; signed-in areas and the API can't.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/api/', '/dashboard', '/admin', '/staff', '/onboarding', '/select-group', '/auth/'] }],
    sitemap: `${SITE.url}/sitemap.xml`,
  }
}
