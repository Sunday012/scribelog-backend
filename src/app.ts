import "reflect-metadata";
import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Module, Param, Post, Query, Req } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { json, type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";
import { InvitationError } from "./invitations.js";
import { normalizeInvitationCode } from "./invitation-code.js";
import type { createPostgresRuntime } from "./postgres-runtime.js";

type Runtime = ReturnType<typeof createPostgresRuntime>;
const runtimeToken = Symbol("Scribe Log invitation runtime");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

@Controller()
class InvitationController {
  constructor(@Inject(runtimeToken) private readonly runtime: Runtime) {}

  @Get("health")
  health() {
    return { ok: true };
  }

  @Get("api/activation/sandbox")
  async sandboxConfig(@Req() request: Request) { return this.runtime.activation.config(await this.session(request)); }

  @Post("api/activation/sandbox/start")
  @HttpCode(200)
  async startSandbox(@Req() request: Request, @Body("churchName") name: unknown) {
    return this.runtime.activation.start(await this.session(request), name);
  }

  @Post("api/activation/sandbox/finish")
  @HttpCode(200)
  async finishSandbox(@Req() request: Request) {
    return this.runtime.activation.finish(await this.session(request));
  }

  @Post("api/activation/sandbox/onboarding/start")
  @HttpCode(200)
  async startOnboarding(@Req() request: Request) {
    return this.runtime.activation.startOnboarding(await this.session(request));
  }

  @Post("api/activation/sandbox/onboarding/code")
  @HttpCode(200)
  async onboardingCode(@Req() request: Request) {
    return this.runtime.activation.onboardingCode(await this.session(request));
  }

  @Post("api/activation/sandbox/onboarding/verify")
  @HttpCode(200)
  async verifyOnboardingCode(@Req() request: Request, @Body("code") code: unknown) {
    return this.runtime.activation.verifyOnboardingCode(await this.session(request), code);
  }

  @Post("api/activation/sandbox/onboarding/redeem")
  @HttpCode(200)
  async redeemOnboardingCode(@Req() request: Request, @Body("code") code: unknown, @Body("churchName") churchName: unknown, @Body("responsibilities") responsibilities: unknown) {
    return this.runtime.activation.redeemOnboardingCode(await this.session(request), code, churchName, responsibilities);
  }

  @Get("api/workspaces")
  async workspaces(@Req() request: Request) {
    const user = await this.session(request);
    return { workspaces: await this.runtime.invitations.workspaces(user.id) };
  }

  @Get("api/workspaces/:workspace/profile")
  async workspaceProfile(@Req() request: Request, @Param("workspace") workspace: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.profiles.read(workspace, user.id);
  }

  @Post("api/workspaces/:workspace/profile")
  @HttpCode(200)
  async saveWorkspaceProfile(@Req() request: Request, @Param("workspace") workspace: string, @Body() profile: unknown) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.profiles.write(workspace, user.id, profile);
  }

  @Get("api/workspaces/:workspace/organisation")
  async workspaceOrganisation(@Req() request: Request, @Param("workspace") workspace: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.organisation.read(workspace, user.id);
  }

  @Post("api/workspaces/:workspace/organisation/levels")
  @HttpCode(200)
  async saveOrganisationLevels(@Req() request: Request, @Param("workspace") workspace: string, @Body("levels") levels: unknown) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.organisation.saveLevels(workspace, user.id, levels);
  }

  @Post("api/workspaces/:workspace/organisation/units")
  async createOrganisationUnit(@Req() request: Request, @Param("workspace") workspace: string, @Body() unit: { name?: unknown; levelId?: unknown } | undefined) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.organisation.createUnit(workspace, user.id, unit);
  }

  @Get("api/workspaces/:workspace/people")
  async workspacePeople(@Req() request: Request, @Param("workspace") workspace: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.people.list(workspace, user.id);
  }

  @Post("api/workspaces/:workspace/people")
  async createPeopleRecord(@Req() request: Request, @Param("workspace") workspace: string, @Body() record: unknown) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.people.create(workspace, user.id, record);
  }

  @Post("api/workspaces/:workspace/people/:record/approve")
  @HttpCode(200)
  async approvePeopleRecord(@Req() request: Request, @Param("workspace") workspace: string, @Param("record") record: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    if (!uuid.test(record)) throw new InvitationError(404, "Membership record not found.");
    return this.runtime.people.approve(workspace, user.id, record);
  }

  @Get("api/workspaces/:workspace/records")
  async workspaceRecords(@Req() request: Request, @Param("workspace") workspace: string, @Query("page") page: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.modules.list(workspace, user.id, page);
  }

  @Post("api/workspaces/:workspace/records")
  async createWorkspaceRecord(@Req() request: Request, @Param("workspace") workspace: string, @Query("page") page: string, @Body() body: unknown) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.modules.create(workspace, user.id, page, body);
  }

  @Post("api/workspaces/:workspace/records/:record/approve")
  @HttpCode(200)
  async approveWorkspaceRecord(@Req() request: Request, @Param("workspace") workspace: string, @Param("record") record: string, @Query("page") page: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    if (!uuid.test(record)) throw new InvitationError(404, "Record not found.");
    return this.runtime.modules.approve(workspace, user.id, page, record);
  }

  @Post("api/workspaces/:workspace/appointments/:record")
  @HttpCode(200)
  async updateWorkspaceAppointment(@Req() request: Request, @Param("workspace") workspace: string, @Param("record") record: string, @Body() body: unknown) {
    const user = await this.session(request);
    this.checkId(workspace);
    if (!uuid.test(record)) throw new InvitationError(404, "Appointment not found.");
    return this.runtime.modules.updateAppointment(workspace, user.id, record, body);
  }

  @Get("api/workspaces/:workspace/activity")
  async workspaceActivity(@Req() request: Request, @Param("workspace") workspace: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    return this.runtime.modules.audit(workspace, user.id);
  }

  @Post("api/workspaces/:workspace/invitations")
  async issue(@Req() request: Request, @Param("workspace") workspace: string,
    @Body() data: { email?: unknown; role?: unknown; setupLevelId?: unknown } | undefined) {
    const user = await this.session(request);
    this.checkId(workspace);
    const email = typeof data?.email === "string" ? data.email.trim().toLowerCase() : null;
    const role = data?.role ?? "viewer";
    const setupLevelId = data?.setupLevelId;
    if ((data?.email != null && (!email || email.length > 254 || !emailPattern.test(email))) ||
      (role !== "viewer" && role !== "admin") ||
      (setupLevelId !== undefined && (role !== "admin" || typeof setupLevelId !== "string" || !setupLevelId || setupLevelId.length > 36))) {
      throw new InvitationError(400, "Choose a valid recipient, role and church tier.");
    }
    const invite = await this.runtime.invitations.issue(workspace, user.id, { email, role, setupLevelId });
    if (!email) return invite;

    // Use the app's configured origin, not client-controlled headers, and keep the code out of request URLs.
    const url = new URL("/invite", this.runtime.origin);
    url.hash = new URLSearchParams({ invitation: invite.code }).toString();
    const purpose = invite.setupTier
      ? `set up a new ${invite.setupTier} church under ${invite.workspace.name}`
      : `join ${invite.workspace.name} as ${role === "admin" ? "an admin" : "a member"}`;
    const text = `You’ve been invited to ${purpose} on Scribe Log.

Accept your invitation: ${url.href}

Invitation code: ${invite.code}
Sign in with the email address that received this invitation. This single-use invitation expires after seven days.

If you weren’t expecting this invitation, you can ignore this email.`;
    try {
      await this.runtime.sendEmail(email, "Your Scribe Log invitation", url.href, { text }, `workspace-invite/${invite.id}`);
      return { ...invite, emailStatus: "sent" };
    } catch {
      // Keep the valid invite available to share. Never expose the provider response, recipient, or code in logs.
      console.warn("Scribe Log invitation email was not confirmed", invite.id);
      return { ...invite, emailStatus: "unconfirmed" };
    }
  }

  @Get("api/workspaces/:workspace/invitations")
  async history(@Req() request: Request, @Param("workspace") workspace: string, @Query("offset") rawOffset?: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    const offset = Number(rawOffset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
      throw new InvitationError(400, "Invalid invitation page.");
    }
    return this.runtime.invitations.history(workspace, user.id, offset);
  }

  @Post("api/workspaces/:workspace/invitations/:id/copy-code")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async copyInvitationCode(@Req() request: Request, @Param("workspace") workspace: string, @Param("id") id: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    this.checkId(id);
    return this.runtime.invitations.copyCode(workspace, user.id, id);
  }

  @Post("api/workspaces/:workspace/invitations/:id/replace-code")
  @HttpCode(200)
  async replaceInvitationCode(@Req() request: Request, @Param("workspace") workspace: string, @Param("id") id: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    this.checkId(id);
    return this.runtime.invitations.copyCode(workspace, user.id, id, true);
  }

  @Delete("api/workspaces/:workspace/invitations/:id")
  @HttpCode(204)
  async revoke(@Req() request: Request, @Param("workspace") workspace: string, @Param("id") id: string) {
    const user = await this.session(request);
    this.checkId(workspace);
    this.checkId(id);
    await this.runtime.invitations.revoke(workspace, user.id, id);
  }

  @Post("api/invitations/verify")
  @HttpCode(200)
  async verifyInvitation(@Body("code") rawCode: unknown) {
    const code = normalizeInvitationCode(rawCode);
    if (!code) throw new InvitationError(400, "Enter the complete invitation code.");
    return this.runtime.invitations.verify(code);
  }

  @Post("api/invitations/redeem")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async redeem(@Req() request: Request, @Body("code") rawCode: unknown, @Body("churchName") churchName: unknown) {
    const user = await this.session(request);
    const email = user.emailVerified && !user.email.endsWith("@phone.scribelog.invalid") ? user.email.toLowerCase() : null;
    if (!email && !(user.phoneNumber && user.phoneNumberVerified)) {
      throw new InvitationError(403, "Verify your email address or phone number first.");
    }
    const code = normalizeInvitationCode(rawCode);
    if (!code) throw new InvitationError(400, "Enter the complete invitation code.");
    return this.runtime.invitations.redeem(code, { id: user.id, email }, churchName);
  }

  private async session(request: Request) {
    const session = await this.runtime.auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session?.user) throw new InvitationError(401, "Sign in to continue.");
    return session.user;
  }

  private checkId(value: string) {
    if (!uuid.test(value)) throw new InvitationError(404, "Workspace or invitation not found.");
  }
}

export async function createApp(runtime: Runtime) {
  @Module({ controllers: [InvitationController], providers: [{ provide: runtimeToken, useValue: runtime }] })
  class AppModule {}

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    logger: ["error", "warn"],
  });
  const authHandler = toNodeHandler(runtime.auth);
  app.use((request: Request, response: Response, next: NextFunction) => {
    response.setHeader("Cache-Control", "no-store");
    if (!request.path.startsWith("/api/")) return next();
    if (request.path.startsWith("/api/auth/")) {
      const peer = request.socket.remoteAddress;
      const forwarded = peer === runtime.trustedProxyIp && typeof request.headers["x-forwarded-for"] === "string"
        ? request.headers["x-forwarded-for"].split(",").at(-1)?.trim() : undefined;
      request.headers["x-scribelog-client-ip"] = forwarded || peer || "";
      void authHandler(request, response).catch(next);
      return;
    }
    const origins = runtime.trustedOrigins ?? [runtime.origin];
    if (request.method !== "GET" && !origins.includes(request.headers.origin ?? "")) {
      response.status(403).json({ error: "Origin not allowed." });
      return;
    }
    next();
  });
  const smallJson = json({ limit: "4kb" });
  const profileJson = json({ limit: "192kb", inflate: false });
  app.use((request: Request, response: Response, next: NextFunction) => {
    const isProfileWrite = request.method === "POST" && /^\/api\/workspaces\/[0-9a-f-]{36}\/profile\/?$/i.test(request.path);
    (isProfileWrite ? profileJson : smallJson)(request, response, next);
  });
  const server: Server = app.getHttpServer();
  server.requestTimeout = 15000;
  return app;
}
