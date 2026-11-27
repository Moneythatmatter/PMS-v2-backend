import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { supabase } from "../../utils/supabase.js";
import { foModel } from "../../models/front-office/index.js";
import { toCamel } from "../../utils/mappers.js";
import {
  getActivePropertyId,
  getActiveTenantId,
} from "../../utils/request-context.js";
export type GuestDocumentRecord = {
  id: string;
  propertyId?: string | null;
  tenantId?: string | null;
  guestId: string;
  reservationId?: string | null;
  documentType?: string | null;
  fileName: string;
  mimeType?: string | null;
  fileSize?: number | null;
  dataUrl: string;
  uploadedBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

/** null = unknown, true = use local disk, false = use Supabase table */
let preferLocalStore: boolean | null = null;

const LOCAL_DIR = path.resolve(process.cwd(), ".data", "guest-documents");

function isMissingTableError(message: string): boolean {
  return /Could not find the table ['"]?public\.guest_documents['"]?/i.test(
    message,
  );
}

async function ensureLocalDir(): Promise<void> {
  await mkdir(LOCAL_DIR, { recursive: true });
}

function localPath(id: string): string {
  return path.join(LOCAL_DIR, `${id}.json`);
}

async function readLocal(id: string): Promise<GuestDocumentRecord | null> {
  try {
    const raw = await readFile(localPath(id), "utf8");
    return JSON.parse(raw) as GuestDocumentRecord;
  } catch {
    return null;
  }
}

async function listLocal(filters: {
  guestId?: string;
  reservationId?: string;
}): Promise<GuestDocumentRecord[]> {
  await ensureLocalDir();
  const propertyId = getActivePropertyId();
  const tenantId = getActiveTenantId();
  const names = await readdir(LOCAL_DIR);
  const rows: GuestDocumentRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const row = await readLocal(name.slice(0, -5));
    if (!row) continue;
    if (propertyId && row.propertyId && row.propertyId !== propertyId) continue;
    if (tenantId && row.tenantId && row.tenantId !== tenantId) continue;
    if (filters.guestId && row.guestId !== filters.guestId) continue;
    if (filters.reservationId && row.reservationId !== filters.reservationId) {
      continue;
    }
    rows.push(row);
  }
  return rows.sort((a, b) =>
    String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
  );
}

async function writeLocal(row: GuestDocumentRecord): Promise<GuestDocumentRecord> {
  await ensureLocalDir();
  await writeFile(localPath(row.id), JSON.stringify(row), "utf8");
  return row;
}

async function supabaseAvailable(): Promise<boolean> {
  if (preferLocalStore === true) return false;
  if (preferLocalStore === false) return true;

  const { error } = await supabase
    .from(foModel.tables.guestDocuments)
    .select("id")
    .limit(1);

  if (error && isMissingTableError(error.message)) {
    preferLocalStore = true;
    console.warn(
      "[guest-documents] public.guest_documents missing — using local .data store. " +
        "Run backend/sql/fo-guest-documents.sql in Supabase when convenient.",
    );
    return false;
  }

  // Other errors (network, RLS) — still try Supabase for writes; don't flip permanently.
  if (!error) preferLocalStore = false;
  return true;
}

export const GuestDocumentService = {
  async list(filters: {
    guestId?: string;
    reservationId?: string;
  }): Promise<GuestDocumentRecord[]> {
    if (!(filters.guestId || filters.reservationId)) return [];

    if (!(await supabaseAvailable())) {
      return listLocal(filters);
    }

    let query = supabase.from(foModel.tables.guestDocuments).select("*");
    const propertyId = getActivePropertyId();
    const tenantId = getActiveTenantId();
    if (propertyId) query = query.eq("property_id", propertyId);
    if (tenantId) query = query.eq("tenant_id", tenantId);
    if (filters.guestId) query = query.eq("guest_id", filters.guestId);
    if (filters.reservationId) {
      query = query.eq("reservation_id", filters.reservationId);
    }
    query = query.order("created_at", { ascending: false });

    const { data, error } = await query;
    if (error) {
      if (isMissingTableError(error.message)) {
        preferLocalStore = true;
        return listLocal(filters);
      }
      throw new Error(error.message);
    }
    return toCamel<GuestDocumentRecord[]>(data ?? []);
  },

  async get(id: string): Promise<GuestDocumentRecord | null> {
    if (!(await supabaseAvailable())) {
      return readLocal(id);
    }

    let query = supabase
      .from(foModel.tables.guestDocuments)
      .select("*")
      .eq("id", id);
    const propertyId = getActivePropertyId();
    const tenantId = getActiveTenantId();
    if (propertyId) query = query.eq("property_id", propertyId);
    if (tenantId) query = query.eq("tenant_id", tenantId);

    const { data, error } = await query.maybeSingle();
    if (error) {
      if (isMissingTableError(error.message)) {
        preferLocalStore = true;
        return readLocal(id);
      }
      throw new Error(error.message);
    }
    return data ? toCamel<GuestDocumentRecord>(data as Record<string, unknown>) : null;
  },

  async create(
    input: Omit<GuestDocumentRecord, "id" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ): Promise<GuestDocumentRecord> {
    const now = new Date().toISOString();
    const row: GuestDocumentRecord = {
      id: input.id || crypto.randomUUID(),
      propertyId: input.propertyId ?? getActivePropertyId() ?? null,
      tenantId: input.tenantId ?? getActiveTenantId() ?? null,
      guestId: input.guestId,
      reservationId: input.reservationId ?? null,
      documentType: input.documentType ?? null,
      fileName: input.fileName,
      mimeType: input.mimeType ?? null,
      fileSize: input.fileSize ?? null,
      dataUrl: input.dataUrl,
      uploadedBy: input.uploadedBy ?? null,
      createdAt: now,
      updatedAt: now,
    };

    if (!(await supabaseAvailable())) {
      return writeLocal(row);
    }

    try {
      return await foModel.create<GuestDocumentRecord>(
        foModel.tables.guestDocuments,
        row as unknown as Record<string, unknown>,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (
        isMissingTableError(message) ||
        /Guest ID documents table is missing/i.test(message)
      ) {
        preferLocalStore = true;
        return writeLocal(row);
      }
      throw e instanceof Error ? e : new Error(message);
    }
  },

  async remove(id: string): Promise<void> {
    if (!(await supabaseAvailable())) {
      try {
        await unlink(localPath(id));
      } catch {
        /* already gone */
      }
      return;
    }

    const { error } = await supabase
      .from(foModel.tables.guestDocuments)
      .delete()
      .eq("id", id);
    if (error) {
      if (isMissingTableError(error.message)) {
        preferLocalStore = true;
        try {
          await unlink(localPath(id));
        } catch {
          /* already gone */
        }
        return;
      }
      throw new Error(error.message);
    }
  },
};
