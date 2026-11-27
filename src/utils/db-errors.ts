import { ConflictError, DatabaseError } from "../errors/index.js";

const RLS_HINT =
  "Supabase Row Level Security blocked this write. " +
  "Fix (pick one): (1) Add SUPABASE_SERVICE_ROLE_KEY to backend/.env and restart the backend, " +
  "or (2) run backend/sql/fb-pos-v2-rls.sql (F&B POS v2 tables) or the RLS section in food-beverages-schema.sql in the Supabase SQL Editor.";

const MISSING_TABLE_HINTS: Record<string, string> = {
  guest_documents:
    "Guest ID documents table is missing. Run backend/sql/fix-folio-tenant-guest-documents.sql in the Supabase SQL Editor, then retry the upload.",
};

export function throwIfRlsError(message: string): never {
  if (/row-level security/i.test(message)) {
    throw new DatabaseError(RLS_HINT);
  }
  const missingTable = message.match(
    /Could not find the table 'public\.([^']+)' in the schema cache/i,
  )?.[1];
  if (missingTable) {
    throw new DatabaseError(
      MISSING_TABLE_HINTS[missingTable] ??
        `Database table "${missingTable}" is missing from Supabase. Apply the matching SQL under backend/sql/ and run: notify pgrst, 'reload schema';`,
    );
  }
  if (/duplicate key value violates unique constraint/i.test(message)) {
    throw new ConflictError(`Duplicate entry: ${duplicateField(message)} already exists in this property.`);
  }
  throw new Error(message);
}

function duplicateField(message: string): string {
  const name = message.match(/constraint "([^"]+)"/)?.[1] ?? "";
  const field = ["item_code", "recipe_code", "table_no", "table_number", "order_no", "bill_no", "kot_number", "code", "name"]
    .find((f) => name.includes(`_${f}_`) || name.endsWith(`_${f}`));
  return field ? `this ${field.replace(/_/g, " ")}` : "a record with the same value";
}
