import type { Request, Response } from "express";
import { GuestDocumentService } from "../../services/front-office/guest-document.service.js";
import {
  guestDocumentCreateSchema,
  guestDocumentUpdateSchema,
} from "../../validators/front-office.js";
import { parseBody } from "../../utils/validate.js";
import { fail, fromError, ok } from "../../utils/response.js";
import { getRequestStore } from "../../utils/request-context.js";
import { foModel } from "../../models/front-office/index.js";

export async function listGuestDocuments(req: Request, res: Response) {
  try {
    const guestId = req.query.guestId as string | undefined;
    const reservationId = req.query.reservationId as string | undefined;
    if (!guestId && !reservationId) {
      return ok(res, []);
    }
    const rows = await GuestDocumentService.list({ guestId, reservationId });
    return ok(res, rows);
  } catch (e) {
    return fromError(res, e);
  }
}

export async function getGuestDocument(req: Request, res: Response) {
  try {
    const row = await GuestDocumentService.get(String(req.params.id));
    if (!row) return fail(res, "Not found", 404);
    return ok(res, row);
  } catch (e) {
    return fromError(res, e);
  }
}

export async function createGuestDocument(req: Request, res: Response) {
  try {
    const body = parseBody(
      guestDocumentCreateSchema,
      req.body,
    ) as Record<string, unknown>;
    body.uploadedBy =
      getRequestStore()?.userId ?? body.uploadedBy ?? null;
    if (!body.id) body.id = foModel.newId("GD");
    const row = await GuestDocumentService.create(
      body as Parameters<typeof GuestDocumentService.create>[0],
    );
    return ok(res, row, 201);
  } catch (e) {
    return fromError(res, e);
  }
}

export async function updateGuestDocument(req: Request, res: Response) {
  try {
    const id = String(req.params.id);
    const existing = await GuestDocumentService.get(id);
    if (!existing) return fail(res, "Not found", 404);
    const patch = parseBody(
      guestDocumentUpdateSchema,
      req.body,
    ) as Record<string, unknown>;
    // Updates are rare; recreate via delete+create is avoided — patch local/supabase lightly.
    const next = {
      ...existing,
      documentType:
        patch.documentType !== undefined
          ? (patch.documentType as string | null)
          : existing.documentType,
      reservationId:
        patch.reservationId !== undefined
          ? (patch.reservationId as string | null)
          : existing.reservationId,
      updatedAt: new Date().toISOString(),
    };
    await GuestDocumentService.remove(id);
    const row = await GuestDocumentService.create(next);
    return ok(res, row);
  } catch (e) {
    return fromError(res, e);
  }
}

export async function removeGuestDocument(req: Request, res: Response) {
  try {
    const id = String(req.params.id);
    await GuestDocumentService.remove(id);
    return ok(res, { id });
  } catch (e) {
    return fromError(res, e);
  }
}
