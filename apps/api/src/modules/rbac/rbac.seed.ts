import type { PrismaClient } from "../../../generated/prisma";
import { PERMISSIONS, PERMISSION_CATEGORIES, ROLE_PERMISSIONS } from "./permissions.constants";

/**
 * Idempotent: every write is an upsert keyed on the unique `name`/
 * `constant`, safe to re-run (Module 1B.1 Engineering Plan §8, §18
 * decision confirming seed idempotency as a requirement). Re-running
 * also converges: grants a seeded role no longer has in ROLE_PERMISSIONS
 * are removed.
 */
export async function seedRbac(prisma: PrismaClient): Promise<void> {
  const categoryByPermission = new Map<string, string>();
  for (const [category, perms] of Object.entries(PERMISSION_CATEGORIES)) {
    for (const perm of perms) categoryByPermission.set(perm, category);
  }

  for (const constant of Object.values(PERMISSIONS)) {
    await prisma.permission.upsert({
      where: { constant },
      update: { category: categoryByPermission.get(constant) ?? "Uncategorized" },
      create: { constant, category: categoryByPermission.get(constant) ?? "Uncategorized" },
    });
  }

  for (const [roleName, permissionConstants] of Object.entries(ROLE_PERMISSIONS)) {
    const role = await prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: { name: roleName },
    });

    const permissions = await prisma.permission.findMany({
      where: { constant: { in: permissionConstants } },
    });

    for (const permission of permissions) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
        update: {},
        create: { roleId: role.id, permissionId: permission.id },
      });
    }

    // Audit remediation (re-audit): upsert-only seeding could grant but
    // never revoke, so a permission removed from a role in
    // ROLE_PERMISSIONS stayed granted in every already-seeded database.
    // ROLE_PERMISSIONS is the source of truth for the system roles it
    // names: drop any grant this role holds that the map no longer lists.
    // Scoped to `role.id`, so a role absent from the map is never touched.
    await prisma.rolePermission.deleteMany({
      where: { roleId: role.id, permissionId: { notIn: permissions.map((permission) => permission.id) } },
    });
  }
}
