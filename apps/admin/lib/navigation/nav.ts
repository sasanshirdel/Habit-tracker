/**
 * The console's navigation (P10-06, ADR-0089). Each item names the permission it needs — or, for a
 * section with several read permissions, the list of which **any one** opens it (P10-08 Billing);
 * the shell shows an item only when the session's permission list (`GET /admin/auth/session`,
 * ADR-0086) holds it. UX only: the API enforces every permission on every request (deny by
 * default), and a section shows only the parts the role may read.
 */
export const NAV_ITEMS = [
  { key: 'overview', href: '/', permission: null },
  { key: 'admins', href: '/admins', permission: 'admins.read' },
  { key: 'audit', href: '/audit', permission: 'audit.read' },
  { key: 'users', href: '/users', permission: 'users.read' },
  {
    key: 'billing',
    href: '/billing',
    permission: ['plans.read', 'subscriptions.read', 'payments.read'],
  },
  { key: 'ai', href: '/ai', permission: 'ai.read' },
  { key: 'content', href: '/content', permission: 'content.read' },
  { key: 'support', href: '/support', permission: 'support.tickets.read' },
  { key: 'system', href: '/system', permission: 'system.read' },
  { key: 'monitoring', href: '/monitoring', permission: 'security.read' },
  { key: 'security', href: '/security', permission: null },
] as const;

export type NavItem = (typeof NAV_ITEMS)[number];

function allows(item: NavItem, permissions: readonly string[]): boolean {
  if (item.permission === null) return true;
  if (typeof item.permission === 'string') return permissions.includes(item.permission);
  return item.permission.some((p) => permissions.includes(p));
}

export function visibleNavItems(permissions: readonly string[]): NavItem[] {
  return NAV_ITEMS.filter((item) => allows(item, permissions));
}

/** Whether the session may open `pathname` (locale-less, e.g. `/audit/…`). */
export function canOpen(pathname: string, permissions: readonly string[]): boolean {
  const item = [...NAV_ITEMS]
    .filter((i) => i.href !== '/')
    .find((i) => pathname === i.href || pathname.startsWith(`${i.href}/`));
  return !item || allows(item, permissions);
}

export function hasPermission(permissions: readonly string[], permission: string): boolean {
  return permissions.includes(permission);
}
