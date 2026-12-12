/**
 * The console's navigation (P10-06, ADR-0089). Each item names the permission it needs; the shell
 * shows an item only when the session's permission list (`GET /admin/auth/session`, ADR-0086)
 * holds it. UX only: the API enforces every permission on every request (deny by default).
 */
export const NAV_ITEMS = [
  { key: 'overview', href: '/', permission: null },
  { key: 'admins', href: '/admins', permission: 'admins.read' },
  { key: 'audit', href: '/audit', permission: 'audit.read' },
  { key: 'system', href: '/system', permission: 'system.read' },
  { key: 'security', href: '/security', permission: null },
] as const;

export type NavItem = (typeof NAV_ITEMS)[number];

export function visibleNavItems(permissions: readonly string[]): NavItem[] {
  return NAV_ITEMS.filter(
    (item) => item.permission === null || permissions.includes(item.permission),
  );
}

/** Whether the session may open `pathname` (locale-less, e.g. `/audit/…`). */
export function canOpen(pathname: string, permissions: readonly string[]): boolean {
  const item = [...NAV_ITEMS]
    .filter((i) => i.href !== '/')
    .find((i) => pathname === i.href || pathname.startsWith(`${i.href}/`));
  return !item || item.permission === null || permissions.includes(item.permission);
}

export function hasPermission(permissions: readonly string[], permission: string): boolean {
  return permissions.includes(permission);
}
