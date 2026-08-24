import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthSession, WebAuth } from "./auth";
import type { CodexDeviceOAuth } from "./codex-device-oauth";
import type { ChannelRouter } from "./channel-router";
import type { ProfileStore, PublicProfileState } from "./profile-store";

type ControlRoutesOptions = {
  activateProfile: (
    mode: "account" | "channel",
    id: string,
  ) => Promise<boolean>;
  auth: WebAuth;
  channelRouter: ChannelRouter;
  disableProfile: () => Promise<boolean>;
  oauth: CodexDeviceOAuth;
  profileStore: ProfileStore;
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
  updateAccountTaskSharing: (enabled: boolean) => Promise<{
    applied: boolean;
    restarting: boolean;
    settings: PublicProfileState["settings"];
  }>;
  updateRetryFailedChannelRequests: (enabled: boolean) => Promise<{
    applied: boolean;
    settings: PublicProfileState["settings"];
  }>;
  updateSystemPrompt: (systemPrompt: unknown) => Promise<{
    applied: boolean;
    restarting: boolean;
    settings: PublicProfileState["settings"];
  }>;
  updateChannelProfile: (
    id: string,
    input: {
      apiKey?: unknown;
      apiFormat?: unknown;
      baseUrl: unknown;
      enabled?: unknown;
      failoverPriority?: unknown;
      headers?: unknown;
      model: unknown;
      models?: unknown;
      name: unknown;
      notes?: unknown;
      queryParams?: unknown;
      requestMaxRetries?: unknown;
      streamIdleTimeoutMs?: unknown;
    },
  ) => Promise<{ applied: boolean; channel: unknown; restarting: boolean }>;
};

function bodyRecord(request: FastifyRequest): Record<string, unknown> {
  if (typeof request.body !== "object" || request.body === null) {
    throw new Error("Expected a JSON object body");
  }
  return request.body as Record<string, unknown>;
}

function requestSession(request: FastifyRequest, auth: WebAuth): AuthSession {
  const session = auth.authenticate(request.headers.cookie);
  if (!session) {
    throw new Error("Authentication required");
  }
  return session;
}

export function requireMutationAccess(
  request: FastifyRequest,
  auth: WebAuth,
): AuthSession {
  const session = requestSession(request, auth);
  const csrfHeader = request.headers["x-webcodex-csrf"];
  if (typeof csrfHeader !== "string" || csrfHeader !== session.csrfToken) {
    throw new Error("Invalid CSRF token");
  }

  const origin = request.headers.origin;
  const host = request.headers.host;
  if (origin && host) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw new Error("Invalid request origin");
    }
    if (originHost !== host) {
      throw new Error("Cross-origin request rejected");
    }
  }
  return session;
}

function routeId(request: FastifyRequest): string {
  const params = request.params as { id?: unknown };
  if (typeof params.id !== "string") {
    throw new Error("Profile id is required");
  }
  return params.id;
}

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/not found/i.test(message)) {
    return 404;
  }
  if (/authentication/i.test(message)) {
    return 401;
  }
  if (/csrf|cross-origin|origin/i.test(message)) {
    return 403;
  }
  return 400;
}

function errorBody(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) };
}

export function registerControlRoutes(
  app: FastifyInstance,
  options: ControlRoutesOptions,
): void {
  const { auth, channelRouter, oauth, profileStore } = options;

  app.get("/__backend/control/state", async (request, reply) => {
    const session = requestSession(request, auth);
    return reply.header("cache-control", "private, no-store").send({
      ...profileStore.publicState(),
      router: channelRouter.publicState(),
      csrfToken: session.csrfToken,
      supervised: process.env.CODEX_WEB_SUPERVISED === "1",
    });
  });

  app.post(
    "/__backend/control/settings/channel-infinite-retry",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const { enabled } = bodyRecord(request);
        if (typeof enabled !== "boolean") {
          throw new Error("enabled must be a boolean");
        }
        return reply.send(
          await options.updateRetryFailedChannelRequests(enabled),
        );
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post(
    "/__backend/control/settings/account-task-sharing",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const { enabled } = bodyRecord(request);
        if (typeof enabled !== "boolean") {
          throw new Error("enabled must be a boolean");
        }
        return reply.send(await options.updateAccountTaskSharing(enabled));
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post(
    "/__backend/control/settings/system-prompt",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const { systemPrompt } = bodyRecord(request);
        return reply.send(await options.updateSystemPrompt(systemPrompt));
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post("/__backend/control/accounts", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const body = bodyRecord(request);
      const account = await options.runExclusive(() =>
        profileStore.createAccount({
          authJson: body.authJson,
          name: body.name,
        }),
      );
      return reply.code(201).send({ account });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post(
    "/__backend/control/accounts/import-current",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const body = bodyRecord(request);
        const account = await options.runExclusive(() =>
          profileStore.importCurrentAccount(body.name),
        );
        return reply.code(201).send({ account });
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post("/__backend/control/accounts/oauth", async (request, reply) => {
    try {
      const session = requireMutationAccess(request, auth);
      return reply.send(await oauth.start(session.sessionId));
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.get("/__backend/control/accounts/oauth/:id", async (request, reply) => {
    try {
      const session = requestSession(request, auth);
      return reply.send(oauth.status(routeId(request), session.sessionId));
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post(
    "/__backend/control/accounts/oauth/:id/complete",
    async (request, reply) => {
      try {
        const session = requireMutationAccess(request, auth);
        const body = bodyRecord(request);
        const credentials = await oauth.complete(
          routeId(request),
          session.sessionId,
        );
        const account = await options.runExclusive(() =>
          profileStore.createAccount({
            authJson: credentials.authJson,
            name: body.name,
          }),
        );
        return reply.code(201).send({ account });
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post(
    "/__backend/control/accounts/oauth/:id/cancel",
    async (request, reply) => {
      try {
        const session = requireMutationAccess(request, auth);
        oauth.cancel(routeId(request), session.sessionId);
        return reply.send({ ok: true });
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.delete("/__backend/control/accounts/:id", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      await options.runExclusive(() =>
        profileStore.deleteProfile("account", routeId(request)),
      );
      return reply.send({ ok: true });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post(
    "/__backend/control/accounts/:id/activate",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const restarting = await options.activateProfile(
          "account",
          routeId(request),
        );
        return reply.send({ ok: true, restarting });
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post("/__backend/control/channels", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const body = bodyRecord(request);
      const channel = await options.runExclusive(() =>
        profileStore.createChannel({
          apiFormat: body.apiFormat,
          apiKey: body.apiKey,
          baseUrl: body.baseUrl,
          enabled: body.enabled,
          failoverPriority: body.failoverPriority,
          headers: body.headers,
          model: body.model,
          models: body.models,
          name: body.name,
          notes: body.notes,
          queryParams: body.queryParams,
          requestMaxRetries: body.requestMaxRetries,
          streamIdleTimeoutMs: body.streamIdleTimeoutMs,
        }),
      );
      return reply.code(201).send({ channel });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post("/__backend/control/channels/export", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      return reply
        .header("cache-control", "private, no-store")
        .send(profileStore.exportChannels());
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post("/__backend/control/channels/import", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const channels = await options.runExclusive(() =>
        profileStore.importChannels(bodyRecord(request)),
      );
      return reply.code(201).send({ channels, imported: channels.length });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.put("/__backend/control/channels/:id", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const body = bodyRecord(request);
      const result = await options.updateChannelProfile(routeId(request), {
        apiFormat: body.apiFormat,
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
        enabled: body.enabled,
        failoverPriority: body.failoverPriority,
        headers: body.headers,
        model: body.model,
        models: body.models,
        name: body.name,
        notes: body.notes,
        queryParams: body.queryParams,
        requestMaxRetries: body.requestMaxRetries,
        streamIdleTimeoutMs: body.streamIdleTimeoutMs,
      });
      return reply.send(result);
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post("/__backend/control/channels/reorder", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const body = bodyRecord(request);
      await options.runExclusive(() => profileStore.reorderChannels(body.ids));
      return reply.send({ ok: true });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post(
    "/__backend/control/channels/:id/duplicate",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const channel = await options.runExclusive(() =>
          profileStore.duplicateChannel(routeId(request)),
        );
        return reply.code(201).send({ channel });
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post("/__backend/control/channels/:id/models", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const id = routeId(request);
      const result = await channelRouter.discoverModels(id);
      const channel = await options.runExclusive(() =>
        profileStore.updateChannelModels(id, result.models),
      );
      return reply.send({ ...result, channel });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post("/__backend/control/channels/:id/test", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      return reply.send(await channelRouter.testChannel(routeId(request)));
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post("/__backend/control/router/stats/clear", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      channelRouter.clearStats();
      return reply.send({ ok: true });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.delete("/__backend/control/channels/:id", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      await options.runExclusive(() =>
        profileStore.deleteProfile("channel", routeId(request)),
      );
      return reply.send({ ok: true });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });

  app.post(
    "/__backend/control/channels/:id/activate",
    async (request, reply) => {
      try {
        requireMutationAccess(request, auth);
        const restarting = await options.activateProfile(
          "channel",
          routeId(request),
        );
        return reply.send({ ok: true, restarting });
      } catch (error) {
        return reply.code(errorStatus(error)).send(errorBody(error));
      }
    },
  );

  app.post("/__backend/control/disable", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
      const restarting = await options.disableProfile();
      return reply.send({ ok: true, restarting });
    } catch (error) {
      return reply.code(errorStatus(error)).send(errorBody(error));
    }
  });
}
