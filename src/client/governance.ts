/**
 * Which datasource types the platform can actually govern.
 *
 * Monitoring and inspection are both implemented only for PostgreSQL/HGDB in
 * this release: the metric set and the patrol probes are PostgreSQL catalogue
 * queries. The datasource list, the form footer and the configuration centre all
 * read this one list, so a type can never show a switch on one page and be
 * refused by the backend on another.
 */
export const GOVERNED_TYPES = ["POSTGRESQL", "HGDB"] as const;

export function supportsGovernance(type: string | undefined): boolean {
  if (!type) return false;
  return (GOVERNED_TYPES as readonly string[]).includes(type);
}
