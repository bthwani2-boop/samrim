import type { BrowserIdentitySession } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { type CatalogCategoryChange, parseCatalogCategoryPage, parseCatalogCategoryReceipt, prepareCatalogCategoryChange } from "./operator-catalog-categories.ts";
import { type CatalogVerticalChange, parseCatalogVerticalPage, parseCatalogVerticalReceipt, prepareCatalogVerticalChange } from "./operator-catalog-verticals.ts";
import { parseSharedCatalogDraftReceipt, parseSharedCatalogProductPage, prepareSharedCatalogDraftChange, type SharedCatalogDraftChange } from "./operator-shared-catalog.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess } from "./private-owner-request.ts";
import { isPublicId } from "./wire-values.ts";

function invalid(): never {
  throw new DshPublicError(400, "INVALID_REQUEST");
}
function readReceipt<T>(value: T | undefined): T {
  if (value === undefined) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return value;
}
function commandReceipt<T>(value: T | undefined): T {
  if (value === undefined) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  return value;
}
function pagePath(path: string, after?: string) {
  if (after !== undefined && !isPublicId(after)) invalid();
  return after === undefined ? path : path + "?after=" + after;
}
function verticalPath(path: string, vertical: string) {
  if (!isPublicId(vertical)) invalid();
  return path.replace("{verticalID}", vertical);
}

/** Direct Operator catalog presentation port. All six operations use the
 * existing DSH grant lifecycle and canonical native input/receipt parsers. */
export function createBrowserOperatorCatalog(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, origin, session, ["operator"]);
  const actor = admitted.actorId;
  return {
    listVerticals(signal: AbortSignal, after?: string) {
      const path = pagePath(dshOperations.listOperatorCatalogVerticals.path, after);
      return execute(signal, "listOperatorCatalogVerticals", path, undefined,
        raw => readReceipt(parseCatalogVerticalPage(raw, actor, after)));
    },
    changeVertical(signal: AbortSignal, vertical: string, input: CatalogVerticalChange) {
      const path = verticalPath(dshOperations.changeOperatorCatalogVertical.path, vertical);
      const submitted = prepareCatalogVerticalChange(vertical, input);
      if (!submitted) return invalid();
      return execute(signal, "changeOperatorCatalogVertical", path, submitted,
        raw => commandReceipt(parseCatalogVerticalReceipt(raw, actor, vertical, submitted)));
    },
    listCategories(signal: AbortSignal, vertical: string, after?: string) {
      const path = pagePath(verticalPath(dshOperations.listOperatorCatalogCategories.path, vertical), after);
      return execute(signal, "listOperatorCatalogCategories", path, undefined,
        raw => readReceipt(parseCatalogCategoryPage(raw, actor, vertical, after)));
    },
    changeCategory(signal: AbortSignal, vertical: string, category: string, input: CatalogCategoryChange) {
      const path = verticalPath(dshOperations.changeOperatorCatalogCategory.path, vertical).replace("{categoryID}", category);
      const submitted = prepareCatalogCategoryChange(category, input);
      if (!submitted) return invalid();
      return execute(signal, "changeOperatorCatalogCategory", path, submitted,
        raw => commandReceipt(parseCatalogCategoryReceipt(raw, actor, vertical, category, submitted)));
    },
    listSharedProducts(signal: AbortSignal, vertical: string, after?: string) {
      const path = pagePath(verticalPath(dshOperations.listOperatorSharedCatalogProducts.path, vertical), after);
      return execute(signal, "listOperatorSharedCatalogProducts", path, undefined,
        raw => parseSharedCatalogProductPage(raw, actor, vertical, after ?? ""));
    },
    createSharedDraft(signal: AbortSignal, vertical: string, input: SharedCatalogDraftChange) {
      const path = verticalPath(dshOperations.createOperatorSharedCatalogDraft.path, vertical);
      const submitted = prepareSharedCatalogDraftChange(vertical, input);
      if (!submitted) return invalid();
      return execute(signal, "createOperatorSharedCatalogDraft", path, submitted,
        raw => commandReceipt(parseSharedCatalogDraftReceipt(raw, actor, vertical, submitted)));
    },
  };
}
