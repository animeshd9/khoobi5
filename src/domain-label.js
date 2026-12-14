import { DOMAIN_LABEL } from './bank/technical.js'

export const domainLabel = (domain) =>
  DOMAIN_LABEL[domain] || String(domain).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
