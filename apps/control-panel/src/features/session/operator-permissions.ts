import type { IdentityOperatorPermission } from "@bthwani/identity";
import {
  findWorkspaceEntry, type WorkspaceEntry, workspaceRegistry,
} from "../navigation/workspace-registry.ts";

export const operatorPermissionLabels: Record<IdentityOperatorPermission, string> = {
  operations: "العمليات",
  merchant: "التجّار",
  catalog: "الكتالوج",
  marketing: "التسويق",
  finance: "المالية",
  hr: "الموظفون",
  platform_policies: "سياسات المنصّة",
};

// Presentation-only hint. Identity must authorize every protected API request.
export function canEnterOperatorWorkspace(
  verifiedGrants: readonly IdentityOperatorPermission[],
  pathname: string,
  originalOperator = false,
): boolean {
  const entry = findWorkspaceEntry(pathname);
  return entry !== null && canOpenWorkspaceEntry(verifiedGrants, entry, originalOperator);
}

function canOpenWorkspaceEntry(
  grants: readonly IdentityOperatorPermission[], entry: WorkspaceEntry, originalOperator: boolean,
): boolean {
  if (entry.href === "/access") return originalOperator;
  if (grants.length === 0) return false;
  // Read-only landing without private metrics is available to any operator
  // holding at least one current Identity-owned permission.
  if (entry.href === "/workspace") return true;
  return entry.permission !== null && grants.includes(entry.permission);
}

export function visibleWorkspaceEntries(
  grants: readonly IdentityOperatorPermission[], originalOperator = false,
): WorkspaceEntry[] {
  return workspaceRegistry.filter(entry => canOpenWorkspaceEntry(grants, entry, originalOperator));
}
