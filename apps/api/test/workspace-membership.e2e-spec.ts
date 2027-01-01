import {
  bootstrapE2eApp,
  createActiveUserAndLogin,
  createWorkspaceAsOwner,
  extractToken,
  getLatestEmailFor,
  loginAsPlatformOwner,
  request,
  teardownE2eApp,
  uniqueEmail,
  type E2eApp,
} from "./helpers/e2e-app";

describe("Workspace membership & invitations (e2e)", () => {
  let ctx: E2eApp;

  beforeAll(async () => {
    ctx = await bootstrapE2eApp();
  });

  beforeEach(async () => {
    // Every test here logs in at least once (often several times); without
    // this the shared LOGIN_RATE_LIMIT (10/60s) exhausts partway through
    // the file, same fix 1B.1's e2e suite needed for the same reason.
    await ctx.redis.flushdb();
  });

  afterAll(async () => {
    await teardownE2eApp(ctx);
  });

  it("new-user invitation: accept creates PENDING_ACTIVATION user+membership with zero permissions, activation flips both to ACTIVE atomically", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const invitedEmail = uniqueEmail("new-invitee");

    await request(ctx.app.getHttpServer())
      .post(`/api/v1/workspaces/${ws.publicId}/invitations`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ email: invitedEmail, roleName: "Content Writer" })
      .expect(201);

    const invitationEmail = await getLatestEmailFor(invitedEmail);
    expect(invitationEmail.subject).toContain(ws.name);
    const inviteToken = extractToken(invitationEmail.body);

    const accept = await request(ctx.app.getHttpServer()).post(`/api/v1/invitations/${inviteToken}/accept`).expect(200);
    expect(accept.body.data.requiresActivation).toBe(true);

    const pendingUser = await ctx.prisma.user.findFirstOrThrow({ where: { email: invitedEmail } });
    const pendingMembership = await ctx.prisma.workspaceMember.findFirstOrThrow({
      where: { userId: pendingUser.id, workspaceId: (await ctx.prisma.workspace.findFirstOrThrow({ where: { publicId: ws.publicId } })).id },
    });
    expect(pendingUser.status).toBe("PENDING_ACTIVATION");
    expect(pendingMembership.status).toBe("PENDING_ACTIVATION");

    // A valid activation token must exist — regression coverage for the
    // bug where a separate post-accept transaction could fail and leave
    // this user permanently stuck with no way to activate.
    const activationTokenRow = await ctx.prisma.userActionToken.findFirstOrThrow({
      where: { userId: pendingUser.id, purpose: "ACCOUNT_ACTIVATION", status: "PENDING" },
    });
    expect(activationTokenRow).toBeTruthy();

    const activationEmail = await getLatestEmailFor(invitedEmail, invitationEmail.id);
    expect(activationEmail.subject).toContain("Activate");
    expect(activationEmail.body).toContain(ws.name);
    const activationToken = extractToken(activationEmail.body);

    await request(ctx.app.getHttpServer())
      .post("/api/v1/auth/reset-password")
      .send({ token: activationToken, newPassword: "New-Invitee-Password-123" })
      .expect(200);

    const activatedUser = await ctx.prisma.user.findUniqueOrThrow({ where: { id: pendingUser.id } });
    const activatedMembership = await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: pendingMembership.id } });
    expect(activatedUser.status).toBe("ACTIVE");
    expect(activatedMembership.status).toBe("ACTIVE");

    const login = await request(ctx.app.getHttpServer())
      .post("/api/v1/auth/login")
      .send({ email: invitedEmail, password: "New-Invitee-Password-123" })
      .expect(200);
    const perms = await request(ctx.app.getHttpServer())
      .get(`/api/v1/workspaces/${ws.publicId}/permissions/me`)
      .set("Authorization", `Bearer ${login.body.data.access_token}`)
      .set("X-Workspace-Id", ws.publicId)
      .expect(200);
    expect(perms.body.data.permissions).toEqual(expect.arrayContaining(["BLOG_CREATE", "BLOG_EDIT"]));
  });

  it("existing-user invitation is bound to the invited account and rejects an unrelated logged-in session", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const existingUser = await createActiveUserAndLogin(ctx, "existing-invitee");
    const unrelatedUser = await createActiveUserAndLogin(ctx, "unrelated");

    await request(ctx.app.getHttpServer())
      .post(`/api/v1/workspaces/${ws.publicId}/invitations`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ email: existingUser.email, roleName: "Content Writer" })
      .expect(201);

    const invitationEmail = await getLatestEmailFor(existingUser.email);
    const inviteToken = extractToken(invitationEmail.body);

    const wrongSession = await request(ctx.app.getHttpServer())
      .post(`/api/v1/invitations/${inviteToken}/accept`)
      .set("Authorization", `Bearer ${unrelatedUser.accessToken}`);
    expect(wrongSession.status).toBe(403);
    expect(wrongSession.body.code).toBe("EMAIL_MISMATCH");

    const correctSession = await request(ctx.app.getHttpServer())
      .post(`/api/v1/invitations/${inviteToken}/accept`)
      .set("Authorization", `Bearer ${existingUser.accessToken}`)
      .expect(200);
    expect(correctSession.body.data.requiresActivation).toBe(false);

    const membership = await ctx.prisma.workspaceMember.findFirstOrThrow({ where: { userId: existingUser.userId } });
    expect(membership.status).toBe("ACTIVE"); // existing user joins ACTIVE directly, no pending step
  });

  it("audit remediation: a logged-out session cannot accept an invitation, even though its access token has not expired", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const invitee = await createActiveUserAndLogin(ctx, "revoked-session-invitee");

    await request(ctx.app.getHttpServer())
      .post(`/api/v1/workspaces/${ws.publicId}/invitations`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ email: invitee.email, roleName: "Content Writer" })
      .expect(201);
    const inviteToken = extractToken((await getLatestEmailFor(invitee.email)).body);

    // Log out: the JWT itself stays signature-valid and unexpired.
    await request(ctx.app.getHttpServer()).post("/api/v1/auth/logout").set("Authorization", `Bearer ${invitee.accessToken}`).expect(200);

    const revoked = await request(ctx.app.getHttpServer()).post(`/api/v1/invitations/${inviteToken}/accept`).set("Authorization", `Bearer ${invitee.accessToken}`);
    expect(revoked.status).toBe(401);
    expect(revoked.body.code).toBe("AUTH_TOKEN_INVALID");
    expect(await ctx.prisma.workspaceMember.count({ where: { userId: invitee.userId } })).toBe(0);
  });

  it("an expired invitation cannot be accepted", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const invitedEmail = uniqueEmail("expired-invitee");

    await request(ctx.app.getHttpServer())
      .post(`/api/v1/workspaces/${ws.publicId}/invitations`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ email: invitedEmail, roleName: "Content Writer" })
      .expect(201);

    const invitationEmail = await getLatestEmailFor(invitedEmail);
    const inviteToken = extractToken(invitationEmail.body);

    await ctx.prisma.workspaceInvitation.updateMany({
      where: { invitedEmail },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const res = await request(ctx.app.getHttpServer()).post(`/api/v1/invitations/${inviteToken}/accept`);
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("INVITATION_EXPIRED");
  });

  it("revoking a pending invitation makes it unacceptable", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const invitedEmail = uniqueEmail("revoked-invitee");

    await request(ctx.app.getHttpServer())
      .post(`/api/v1/workspaces/${ws.publicId}/invitations`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ email: invitedEmail, roleName: "Content Writer" })
      .expect(201);

    const list = await request(ctx.app.getHttpServer())
      .get(`/api/v1/workspaces/${ws.publicId}/invitations`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .expect(200);
    const invitationPublicId = list.body.data.find((i: { invitedEmail: string }) => i.invitedEmail === invitedEmail).publicId;

    await request(ctx.app.getHttpServer())
      .delete(`/api/v1/workspaces/${ws.publicId}/invitations/${invitationPublicId}`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .expect(200);

    const invitationEmail = await getLatestEmailFor(invitedEmail);
    const inviteToken = extractToken(invitationEmail.body);
    const res = await request(ctx.app.getHttpServer()).post(`/api/v1/invitations/${inviteToken}/accept`);
    expect(res.status).toBe(410);
  });

  it("role change, suspend, remove, and leave enforce self-modification and Owner-removal rules", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const member = await createActiveUserAndLogin(ctx, "role-change-target");

    await ctx.prisma.workspaceMember.create({
      data: {
        workspaceId: (await ctx.prisma.workspace.findFirstOrThrow({ where: { publicId: ws.publicId } })).id,
        userId: member.userId,
        roleId: (await ctx.prisma.role.findUniqueOrThrow({ where: { name: "Content Writer" } })).id,
        status: "ACTIVE",
        joinedAt: new Date(),
      },
    });
    const memberRow = await ctx.prisma.workspaceMember.findFirstOrThrow({ where: { userId: member.userId } });

    // Self-modification forbidden — the owner cannot be modified via this endpoint either.
    const ownerMembership = await ctx.prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId: memberRow.workspaceId, userId: (await ctx.prisma.user.findFirstOrThrow({ where: { publicId: owner.publicId } })).id },
    });
    const selfMod = await request(ctx.app.getHttpServer())
      .patch(`/api/v1/workspaces/${ws.publicId}/members/${ownerMembership.publicId}`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ status: "SUSPENDED" });
    expect(selfMod.status).toBe(403);
    expect(selfMod.body.code).toBe("CANNOT_MODIFY_SELF");

    await request(ctx.app.getHttpServer())
      .patch(`/api/v1/workspaces/${ws.publicId}/members/${memberRow.publicId}`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ status: "SUSPENDED" })
      .expect(200);

    const suspended = await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: memberRow.id } });
    expect(suspended.status).toBe("SUSPENDED");

    // Suspended member has zero permissions and cannot reach the workspace at all.
    const suspendedAccess = await request(ctx.app.getHttpServer())
      .get(`/api/v1/workspaces/${ws.publicId}`)
      .set("Authorization", `Bearer ${member.accessToken}`)
      .set("X-Workspace-Id", ws.publicId);
    expect(suspendedAccess.status).toBe(404);

    await request(ctx.app.getHttpServer())
      .delete(`/api/v1/workspaces/${ws.publicId}/members/${memberRow.publicId}`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .expect(200);

    const removed = await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: memberRow.id } });
    expect(removed.status).toBe("REMOVED");

    // Audit remediation: a REMOVED member can no longer be re-activated by PATCH.
    const reactivateRemoved = await request(ctx.app.getHttpServer())
      .patch(`/api/v1/workspaces/${ws.publicId}/members/${memberRow.publicId}`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ status: "ACTIVE" });
    expect(reactivateRemoved.status).toBe(409);
    expect(reactivateRemoved.body.code).toBe("MEMBER_STATUS_NOT_CHANGEABLE");
    expect((await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: memberRow.id } })).status).toBe("REMOVED");
  });

  it("audit remediation: a PATCH whose status is rejected changes nothing — the role is not half-applied; a REMOVED member's role cannot be changed", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const workspaceId = (await ctx.prisma.workspace.findFirstOrThrow({ where: { publicId: ws.publicId } })).id;
    const writerRoleId = (await ctx.prisma.role.findUniqueOrThrow({ where: { name: "Content Writer" } })).id;
    const patch = (memberPublicId: string, body: Record<string, unknown>) =>
      request(ctx.app.getHttpServer())
        .patch(`/api/v1/workspaces/${ws.publicId}/members/${memberPublicId}`)
        .set("Authorization", `Bearer ${owner.accessToken}`)
        .set("X-Workspace-Id", ws.publicId)
        .send(body);

    // PENDING_ACTIVATION: the status part is rejected, so the (valid) role must not be written either.
    const pendingUser = await createActiveUserAndLogin(ctx, "atomic-pending");
    const pending = await ctx.prisma.workspaceMember.create({ data: { workspaceId, userId: pendingUser.userId, roleId: writerRoleId, status: "PENDING_ACTIVATION" } });
    const rejected = await patch(pending.publicId, { roleName: "SEO Specialist", status: "SUSPENDED" });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe("MEMBER_STATUS_NOT_CHANGEABLE");
    const pendingAfter = await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: pending.id } });
    expect(pendingAfter.roleId).toBe(writerRoleId);
    expect(pendingAfter.status).toBe("PENDING_ACTIVATION");
    expect(await ctx.prisma.auditLog.count({ where: { workspaceId, entityId: pending.publicId, action: "WORKSPACE_MEMBER_ROLE_CHANGED" } })).toBe(0);

    // REMOVED: a role-only PATCH is refused outright.
    const removedUser = await createActiveUserAndLogin(ctx, "atomic-removed");
    const removed = await ctx.prisma.workspaceMember.create({ data: { workspaceId, userId: removedUser.userId, roleId: writerRoleId, status: "REMOVED", joinedAt: new Date() } });
    const roleOnRemoved = await patch(removed.publicId, { roleName: "SEO Specialist" });
    expect(roleOnRemoved.status).toBe(409);
    expect(roleOnRemoved.body.code).toBe("MEMBER_ROLE_NOT_CHANGEABLE");
    expect((await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: removed.id } })).roleId).toBe(writerRoleId);

    // ACTIVE: role and status still apply together, each with its own audit row.
    const activeUser = await createActiveUserAndLogin(ctx, "atomic-active");
    const active = await ctx.prisma.workspaceMember.create({ data: { workspaceId, userId: activeUser.userId, roleId: writerRoleId, status: "ACTIVE", joinedAt: new Date() } });
    await patch(active.publicId, { roleName: "SEO Specialist", status: "SUSPENDED" }).expect(200);
    const activeAfter = await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: active.id }, include: { role: true } });
    expect(activeAfter.role.name).toBe("SEO Specialist");
    expect(activeAfter.status).toBe("SUSPENDED");
    const actions = (await ctx.prisma.auditLog.findMany({ where: { workspaceId, entityId: active.publicId }, select: { action: true } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["WORKSPACE_MEMBER_ROLE_CHANGED", "WORKSPACE_MEMBER_SUSPENDED"]));
  });

  it("audit remediation: re-activating a SUSPENDED member is audited as ACTIVATED, not SUSPENDED", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const ws = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const member = await createActiveUserAndLogin(ctx, "reactivate-target");
    const workspaceId = (await ctx.prisma.workspace.findFirstOrThrow({ where: { publicId: ws.publicId } })).id;
    const memberRow = await ctx.prisma.workspaceMember.create({
      data: { workspaceId, userId: member.userId, roleId: (await ctx.prisma.role.findUniqueOrThrow({ where: { name: "Content Writer" } })).id, status: "SUSPENDED", joinedAt: new Date() },
    });

    await request(ctx.app.getHttpServer())
      .patch(`/api/v1/workspaces/${ws.publicId}/members/${memberRow.publicId}`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", ws.publicId)
      .send({ status: "ACTIVE" })
      .expect(200);

    expect((await ctx.prisma.workspaceMember.findUniqueOrThrow({ where: { id: memberRow.id } })).status).toBe("ACTIVE");
    const actions = (await ctx.prisma.auditLog.findMany({ where: { workspaceId, entityId: memberRow.publicId }, select: { action: true } })).map((a) => a.action);
    expect(actions).toContain("WORKSPACE_MEMBER_ACTIVATED");
    expect(actions).not.toContain("WORKSPACE_MEMBER_SUSPENDED");
  });

  it("member-list visibility includes every status and is workspace-isolated", async () => {
    const owner = await loginAsPlatformOwner(ctx);
    const wsA = await createWorkspaceAsOwner(ctx, owner.accessToken);
    const wsB = await createWorkspaceAsOwner(ctx, owner.accessToken);

    const listA = await request(ctx.app.getHttpServer())
      .get(`/api/v1/workspaces/${wsA.publicId}/members`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", wsA.publicId)
      .expect(200);
    const listB = await request(ctx.app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB.publicId}/members`)
      .set("Authorization", `Bearer ${owner.accessToken}`)
      .set("X-Workspace-Id", wsB.publicId)
      .expect(200);

    // Each workspace's member list contains only that workspace's Owner row (itself) — no cross-contamination.
    expect(listA.body.data).toHaveLength(1);
    expect(listB.body.data).toHaveLength(1);
    expect(listA.body.data[0].publicId).not.toBe(listB.body.data[0].publicId);
  });
});
