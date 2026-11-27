import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { config } from "../../config/index.js";
import { supabase } from "../../utils/supabase.js";
import { toCamel } from "../../utils/mappers.js";
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../errors/index.js";
import type { AuthUserPublic, AuthUserRow } from "../../types/auth.js";
import { buildEmployeePortalContext } from "../employee-portal/employee-context.service.js";
import { TenantService } from "../saas/tenant.service.js";

const USERS_TABLE = "users";

type JwtPayload = {
  sub: string;
  email: string;
  role: string;
  isSuperAdmin?: boolean;
  tenantId?: string | null;
};

async function toPublic(user: AuthUserRow): Promise<AuthUserPublic> {
  const employee = user.employeeId
    ? await buildEmployeePortalContext(user.employeeId)
    : null;
  const tenantId =
    user.tenantId ??
    (await TenantService.getPrimaryTenantId(user.id).catch(() => null));
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    initials: user.initials,
    isSuperAdmin: Boolean(user.isSuperAdmin),
    tenantId: tenantId ?? null,
    employeeId: user.employeeId ?? null,
    employee,
  };
}

function signToken(user: AuthUserPublic): string {
  const payload: JwtPayload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    isSuperAdmin: user.isSuperAdmin,
    tenantId: user.tenantId ?? null,
  };
  return jwt.sign(payload, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions["expiresIn"],
  });
}

function isTransientDbError(message: string): boolean {
  return /schema cache|Timed out acquiring connection|connection pool|PGRST003|502|503|504|fetch failed|ECONNRESET|ETIMEDOUT/i.test(
    message,
  );
}

function authDbError(message: string): AppError {
  if (isTransientDbError(message)) {
    return new AppError(
      `Auth database temporarily unavailable: ${message}. Check Supabase project status / connection pool, then retry.`,
      503,
      "DATABASE_UNAVAILABLE",
    );
  }
  if (/relation .*users.* does not exist|Could not find the table/i.test(message)) {
    return new AppError(
      `Auth database error: ${message}. Did you run sql/auth-users-schema.sql?`,
      500,
      "DATABASE_ERROR",
    );
  }
  return new AppError(`Auth database error: ${message}`, 500, "DATABASE_ERROR");
}

async function findByEmail(email: string): Promise<AuthUserRow | null> {
  const normalized = email.toLowerCase();
  let lastMessage = "";

  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, error } = await supabase
      .from(USERS_TABLE)
      .select("*")
      .eq("email", normalized)
      .maybeSingle();

    if (!error) {
      if (!data) return null;
      return toCamel<AuthUserRow>(data);
    }

    lastMessage = error.message;
    if (!isTransientDbError(lastMessage) || attempt === 3) break;
    await new Promise((r) => setTimeout(r, 250 * attempt));
  }

  throw authDbError(lastMessage || "Unknown database error");
}

async function findById(id: string): Promise<AuthUserRow | null> {
  const { data, error } = await supabase
    .from(USERS_TABLE)
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) {
    throw new AppError(
      `Auth database error: ${error.message}`,
      500,
      "DATABASE_ERROR",
    );
  }
  if (!data) return null;
  return toCamel<AuthUserRow>(data);
}

export const AuthService = {
  async login(email: string, password: string) {
    const normalized = email.trim().toLowerCase();
    if (!normalized || !password) {
      throw new ValidationError("Email and password are required");
    }

    const user = await findByEmail(normalized);
    if (!user) {
      throw new UnauthorizedError("Invalid email or password");
    }

    if (user.status && user.status !== "Active") {
      throw new UnauthorizedError("Account is inactive");
    }

    const okHash = await bcrypt.compare(password, user.passwordHash);
    if (!okHash) {
      throw new UnauthorizedError("Invalid email or password");
    }

    // PMS login requires an active tenant membership (platform super-admins always allowed).
    await TenantService.assertUserCanUsePms(user.id, Boolean(user.isSuperAdmin));

    const publicUser = await toPublic(user);
    const token = signToken(publicUser);
    return { user: publicUser, token };
  },

  /** Platform console (admin app) — only is_super_admin users. */
  async loginPlatform(email: string, password: string) {
    const normalized = email.trim().toLowerCase();
    if (!normalized || !password) {
      throw new ValidationError("Email and password are required");
    }

    const user = await findByEmail(normalized);
    if (!user) {
      throw new UnauthorizedError("Invalid email or password");
    }
    if (user.status && user.status !== "Active") {
      throw new UnauthorizedError("Account is inactive");
    }

    const okHash = await bcrypt.compare(password, user.passwordHash);
    if (!okHash) {
      throw new UnauthorizedError("Invalid email or password");
    }
    if (!user.isSuperAdmin) {
      throw new UnauthorizedError("Platform admin access required");
    }

    const publicUser = await toPublic(user);
    const token = signToken(publicUser);
    return { user: publicUser, token };
  },

  async me(token: string) {
    try {
      const decoded = jwt.verify(token, config.jwtSecret) as JwtPayload;
      const user = await findById(decoded.sub);
      if (!user) throw new NotFoundError("User not found");
      if (user.status && user.status !== "Active") {
        throw new UnauthorizedError("Account is inactive");
      }
      // Drop sessions when the tenant was deactivated after login.
      await TenantService.assertUserCanUsePms(user.id, Boolean(user.isSuperAdmin));
      return await toPublic(user);
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new UnauthorizedError("Invalid or expired token");
    }
  },

  verifyToken(token: string): JwtPayload {
    try {
      return jwt.verify(token, config.jwtSecret) as JwtPayload;
    } catch {
      throw new UnauthorizedError("Invalid or expired token");
    }
  },
};
